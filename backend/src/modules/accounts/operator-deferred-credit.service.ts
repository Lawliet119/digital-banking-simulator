import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { TransactionService } from '@database/transaction.service';
import { AuditReason, AuditService } from '@modules/audit';
import {
  fingerprintReason,
  parseAccountUuid,
  parseStatusReason,
} from './operator-account-status.dto';

export const DEFERRED_CREDIT_ENABLE_ACTION = 'account.deferred_credit.enable';
export const DEFERRED_CREDIT_DISABLE_ACTION = 'account.deferred_credit.disable';

/** The account after the change; no balance and no reason (BR-13). */
export class OperatorDeferredCreditResponseDto {
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  id!: string;

  @ApiProperty({ enum: ['ACTIVE', 'LOCKED'], example: 'ACTIVE' })
  status!: 'ACTIVE' | 'LOCKED';

  @ApiProperty({
    description:
      'Donation account (ADR-17): transfers into it lock only their source and are credited in batches by the worker, about a second later.',
    example: true,
  })
  deferredCredit!: boolean;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-11-29T05:10:00.123Z' })
  updatedAt!: string;
}

interface AccountRow {
  id: string;
  type: 'CHECKING' | 'SAVINGS';
  status: 'ACTIVE' | 'LOCKED';
  deferredCredit: boolean;
  updatedAt: Date;
}

const SELECT_FOR_UPDATE_SQL = `
SELECT a.id, a.type, a.status, a.deferred_credit AS "deferredCredit", a.updated_at AS "updatedAt"
FROM accounts a
JOIN customers c ON c.id = a.customer_id
WHERE a.id = $1::uuid
FOR UPDATE OF a`;

const UPDATE_SQL = `
UPDATE accounts SET deferred_credit = $2, updated_at = clock_timestamp()
WHERE id = $1::uuid
RETURNING updated_at AS "updatedAt"`;

/**
 * ADR-17: an operator turns a customer's CHECKING account into a donation account (deferred
 * credit) or back. One transaction: row lock, flag, fail-closed audit row with the reason's
 * fingerprint. Turning it off leaves the credits already pending to the settlement job, which
 * settles every pending row whatever the flag says now, so nothing is lost and nothing waits for
 * this change. No event: the owner sees no difference in the account, only in how fast it can
 * receive.
 */
@Injectable()
export class OperatorDeferredCreditService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
  ) {}

  set(
    operatorId: string,
    accountId: string,
    rawBody: unknown,
    correlationId: string,
    enabled: boolean,
  ): Promise<OperatorDeferredCreditResponseDto> {
    const id = parseAccountUuid(accountId);
    const reason = parseStatusReason(rawBody);
    const action = enabled ? DEFERRED_CREDIT_ENABLE_ACTION : DEFERRED_CREDIT_DISABLE_ACTION;
    return this.tx.run(async manager => {
      const [row] = await manager.query<AccountRow[]>(SELECT_FOR_UPDATE_SQL, [id]);
      if (!row) throw new NotFoundException('Account not found');
      if (row.type !== 'CHECKING') {
        throw new BadRequestException({
          errors: ['deferred credit is only available for CHECKING accounts'],
        });
      }
      let updatedAt = row.updatedAt;
      if (row.deferredCredit !== enabled) {
        // The pg driver answers an UPDATE ... RETURNING as [rows, affectedCount].
        const [rows] = await manager.query<[{ updatedAt: Date }[], number]>(UPDATE_SQL, [
          id,
          enabled,
        ]);
        updatedAt = rows[0].updatedAt;
      }
      // Audited also when nothing changed, like lock/unlock: the request itself is the fact.
      await this.audit.record(manager, {
        actor: operatorId.toLowerCase(),
        role: 'operator',
        action,
        outcome: 'SUCCESS',
        target: { type: 'account', id: row.id.toLowerCase() },
        correlationId: correlationId.toLowerCase(),
        metadata: { id: fingerprintReason(reason), reason: AuditReason.OPERATOR_DEFERRED_CREDIT },
      });
      return {
        id: row.id.toLowerCase(),
        status: row.status,
        deferredCredit: enabled,
        updatedAt: updatedAt.toISOString(),
      };
    });
  }
}
