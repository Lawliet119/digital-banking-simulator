import { Inject, Injectable, Optional, UnprocessableEntityException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { idCardConfig } from '@config/id-card.config';
import { DEVELOPMENT_ID_CARD_HMAC_KEY } from '@config/validation.schema';
import { TransactionService } from '@database/transaction.service';
import { ErrorCode } from '@common/errors/error-code.enum';
import { AuditService } from '@modules/audit';
import {
  PIN_LOCK_MINUTES,
  PIN_MAX_FAILED_ATTEMPTS,
  hashPin,
  pinMatches,
  weakPinReason,
} from './transaction-pin';

interface PinRow {
  id: string;
  pinHash: Buffer | null;
  failed: number;
  /** Seconds left of the lock by the DATABASE clock; 0 when not locked. */
  lockedFor: number;
}

/**
 * Row of the caller, locked. One statement reads the lock time against the database clock, so the
 * api tasks never disagree about "now". `FOR UPDATE` serializes a burst of parallel guesses: each
 * one sees the counter the previous one left.
 */
const LOCK_SQL = `SELECT id, pin_hash AS "pinHash", pin_failed_attempts AS failed,
  CASE WHEN pin_locked_until > clock_timestamp()
       THEN ceil(extract(epoch FROM pin_locked_until - clock_timestamp()))::int ELSE 0 END AS "lockedFor"
FROM customers WHERE user_id = $1 FOR UPDATE`;

/**
 * ADR-18: the transaction PIN of a customer. Sign-up stores it; every transfer checks it.
 *
 * `verify` runs in ITS OWN committed transaction, before the transfer's one. So a wrong PIN leaves
 * no REJECTED transfer, does not spend the Idempotency-Key (the customer retries the same request
 * with the right PIN), and the failure counter and the lock survive: they are committed even though
 * the request is refused. The PIN is only ever compared in memory and never written anywhere.
 */
@Injectable()
export class TransactionPinService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    // Optional for the same reason as CustomerProfileService: test harnesses without the config group.
    @Optional()
    @Inject(idCardConfig.KEY)
    private readonly idCard?: ConfigType<typeof idCardConfig>,
  ) {}

  /** The hash to store for a new PIN, or a 422 when the PIN is not acceptable. */
  hashForSignUp(userId: string, pin: string, dateOfBirth: string | null): Buffer {
    if (weakPinReason(pin, dateOfBirth)) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.TRANSACTION_PIN_WEAK,
        message: 'The PIN is too easy to guess',
      });
    }
    return hashPin(pin, userId, this.key());
  }

  /**
   * Throws a 422 unless `pin` is the caller's PIN and the PIN is not locked. A right PIN clears
   * the failure counter (one write, and only when it was above 0).
   */
  async verify(userId: string, pin: string | undefined, correlationId: string): Promise<void> {
    // Only an explicit `pinEnforced: false` (NODE_ENV=test, see the schema) skips the check; a
    // missing config means the check runs.
    if (this.idCard?.pinEnforced === false) return;
    if (pin === undefined) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.TRANSACTION_PIN_REQUIRED,
        message: 'The transaction PIN is required',
      });
    }
    const outcome = await this.tx.run(async manager => {
      const [row]: PinRow[] = await manager.query(LOCK_SQL, [userId]);
      if (!row) return { kind: 'unknown' as const };
      if (!row.pinHash) return { kind: 'unset' as const };
      if (row.lockedFor > 0) return { kind: 'locked' as const, seconds: row.lockedFor };
      if (pinMatches(row.pinHash, pin, userId, this.key())) {
        if (row.failed > 0) {
          await manager.query('UPDATE customers SET pin_failed_attempts = 0 WHERE id = $1', [
            row.id,
          ]);
        }
        return { kind: 'ok' as const };
      }
      const failed = row.failed + 1;
      const locks = failed >= PIN_MAX_FAILED_ATTEMPTS;
      if (locks) {
        await manager.query(
          `UPDATE customers SET pin_failed_attempts = 0,
             pin_locked_until = clock_timestamp() + make_interval(mins => $2) WHERE id = $1`,
          [row.id, PIN_LOCK_MINUTES],
        );
      } else {
        await manager.query('UPDATE customers SET pin_failed_attempts = $2 WHERE id = $1', [
          row.id,
          failed,
        ]);
      }
      await this.record(
        manager,
        userId,
        row.id,
        correlationId,
        locks ? 'locked' : 'rejected',
        failed,
      );
      return locks
        ? ({ kind: 'locked' as const, seconds: PIN_LOCK_MINUTES * 60 } as const)
        : ({ kind: 'wrong' as const, attemptsLeft: PIN_MAX_FAILED_ATTEMPTS - failed } as const);
    });

    switch (outcome.kind) {
      case 'ok':
        return;
      case 'wrong':
        throw new UnprocessableEntityException({
          errorCode: ErrorCode.TRANSACTION_PIN_INVALID,
          message: 'The PIN is wrong',
          attemptsLeft: outcome.attemptsLeft,
        });
      case 'locked':
        throw new UnprocessableEntityException({
          errorCode: ErrorCode.TRANSACTION_PIN_LOCKED,
          message: 'Transfers are locked after too many wrong PINs',
          retryAfterSeconds: outcome.seconds,
        });
      case 'unset':
      case 'unknown':
        throw new UnprocessableEntityException({
          errorCode: ErrorCode.TRANSACTION_PIN_NOT_SET,
          message: 'This customer has no transaction PIN',
        });
    }
  }

  private record(
    manager: EntityManager,
    userId: string,
    customerId: string,
    correlationId: string,
    kind: 'rejected' | 'locked',
    failed: number,
  ) {
    return this.audit.record(manager, {
      actor: userId,
      role: 'customer',
      action: kind === 'locked' ? 'transaction_pin.locked' : 'transaction_pin.rejected',
      outcome: 'REJECTED',
      target: { type: 'customer', id: customerId },
      correlationId,
      metadata: { id: customerId, count: failed },
    });
  }

  private key(): string {
    const deployed = ['staging', 'production'].includes(process.env.NODE_ENV ?? '');
    const key = this.idCard?.hmacKey ?? (deployed ? undefined : DEVELOPMENT_ID_CARD_HMAC_KEY);
    if (!key) throw new Error('ID_CARD_HMAC_KEY is not configured');
    return key;
  }
}
