import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable, Logger, Optional, UnprocessableEntityException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { idCardConfig } from '@config/id-card.config';
import { limitsConfig } from '@config/limits.config';
import { DEVELOPMENT_ID_CARD_HMAC_KEY } from '@config/validation.schema';
import { TransactionService } from '@database/transaction.service';
import { ErrorCode } from '@common/errors/error-code.enum';
import { TemporarilyBusyError } from '@common/errors/temporarily-busy.error';
import { Mailer } from '@common/mail';
import { formatMoney, type Money } from '@common/money';
import { AuditService } from '@modules/audit';
import { UserDirectory } from '@modules/identity';
import { AccountNumberReader } from './account-number.reader';

export const OTP_TTL_SECONDS = 300;
export const OTP_RESEND_SECONDS = 60;
export const OTP_MAX_FAILED_ATTEMPTS = 5;
export const OTP_MAX_MAILS = 5;
export const OTP_MAIL_WINDOW_SECONDS = 900;

export interface OtpRequest {
  userId: string;
  sub: string;
  idempotencyKey: string;
  /** Fingerprint of the request the code is for (the one the idempotency key is stored with). */
  requestHash: string;
  toAccountId: string;
  amount: Money;
  code: string | undefined;
  correlationId: string;
}

interface OtpRow {
  id: string;
  requestHash: string;
  codeHash: Buffer;
  failed: number;
  live: boolean;
  /** Seconds since the mail, by the database clock. */
  age: number;
}

const LATEST_SQL = `SELECT id, request_hash AS "requestHash", code_hash AS "codeHash",
  failed_attempts AS failed, expires_at > clock_timestamp() AS live,
  extract(epoch FROM clock_timestamp() - created_at)::float8 AS age
FROM transfer_otps WHERE user_id = $1 AND idem_key = $2 ORDER BY created_at DESC, id LIMIT 1`;

/**
 * ADR-27: the second factor of a transfer above the threshold, a code mailed to the customer.
 *
 * Like the PIN (ADR-18) it is judged in its own committed transaction before the transfer's one, so a
 * refused request moves no money, spends no Idempotency-Key and keeps its failure count. A code is
 * bound to (user, key, request fingerprint): it cannot approve another amount or destination, and the
 * idempotency key makes it single-use. The customer row is locked for both reading and issuing, so
 * parallel guesses and parallel mail requests are judged one at a time.
 */
@Injectable()
export class TransferOtpService {
  private readonly logger = new Logger(TransferOtpService.name);

  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    private readonly mailer: Mailer,
    private readonly directory: UserDirectory,
    private readonly numbers: AccountNumberReader,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
    @Optional()
    @Inject(idCardConfig.KEY)
    private readonly idCard?: ConfigType<typeof idCardConfig>,
  ) {}

  /**
   * A code is needed for a large transfer, and for any transfer that takes what the customer sent
   * today above the daily threshold, so that splitting a large sum does not avoid it. "Above", not
   * "from": exactly a threshold needs none. The total is that of every account of the customer, read
   * from the counter the ledger trigger keeps (BL-418); `day` is today in Vietnam time, and a later
   * day (this task's clock is behind the database) counts too, which only asks for a code more often.
   */
  async requiredFor(
    manager: EntityManager,
    userId: string,
    amount: Money,
    day: string,
  ): Promise<boolean> {
    const { otpAbove, otpDailyAbove } = this.limits.transfer;
    if (amount > otpAbove) return true;
    const [{ total }]: { total: string }[] = await manager.query(
      `SELECT coalesce(sum(a.sent_today), 0)::text AS total
       FROM accounts a JOIN customers c ON c.id = a.customer_id
       WHERE c.user_id = $1 AND a.sent_day >= $2::date`,
      [userId, day],
    );
    return BigInt(total) + amount > otpDailyAbove;
  }

  /**
   * The same question inside the transfer's own transaction, holding the customer's row: transfers of
   * two accounts of one customer are answered one at a time, each seeing what the other committed.
   * Call it after the account rows are locked. Nothing else locks an account while it holds a
   * customer row, so the two locks cannot deadlock.
   */
  async requiredUnderLock(
    manager: EntityManager,
    userId: string,
    amount: Money,
    day: string,
  ): Promise<boolean> {
    await manager.query('SELECT 1 FROM customers WHERE user_id = $1 FOR NO KEY UPDATE', [userId]);
    return this.requiredFor(manager, userId, amount, day);
  }

  /** Returns when the request carries the live code mailed for it; throws the 422 or 503 otherwise. */
  async verify(request: OtpRequest): Promise<void> {
    if (request.code === undefined) return this.ask(request);
    const { code } = request;
    const outcome = await this.tx.run(async manager => {
      const customerId = await this.lockCustomer(manager, request.userId);
      const [row]: OtpRow[] = await manager.query(LATEST_SQL, [
        request.userId,
        request.idempotencyKey,
      ]);
      if (
        !row ||
        row.requestHash !== request.requestHash ||
        !row.live ||
        row.failed >= OTP_MAX_FAILED_ATTEMPTS
      )
        return { kind: 'expired' as const };
      if (timingSafeEqual(row.codeHash, this.hash(request, code))) return { kind: 'ok' as const };
      const failed = row.failed + 1;
      await manager.query('UPDATE transfer_otps SET failed_attempts = $2 WHERE id = $1', [
        row.id,
        failed,
      ]);
      await this.record(manager, request, customerId, 'transfer_otp.rejected', failed);
      return failed >= OTP_MAX_FAILED_ATTEMPTS
        ? { kind: 'expired' as const }
        : { kind: 'wrong' as const, attemptsLeft: OTP_MAX_FAILED_ATTEMPTS - failed };
    });
    if (outcome.kind === 'ok') return;
    if (outcome.kind === 'wrong') {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.TRANSACTION_OTP_INVALID,
        message: 'The code is wrong',
        attemptsLeft: outcome.attemptsLeft,
      });
    }
    throw new UnprocessableEntityException({
      errorCode: ErrorCode.TRANSACTION_OTP_EXPIRED,
      message: 'The code can no longer be used; ask for a new one',
    });
  }

  /** No code in the request: mail one (unless one went out moments ago) and answer 422. Never returns. */
  private async ask(request: OtpRequest): Promise<never> {
    const email = await this.email(request.sub);
    const issued = await this.tx.run(async manager => {
      const customerId = await this.lockCustomer(manager, request.userId);
      const [row]: OtpRow[] = await manager.query(LATEST_SQL, [
        request.userId,
        request.idempotencyKey,
      ]);
      if (
        row &&
        row.requestHash === request.requestHash &&
        row.live &&
        row.failed < OTP_MAX_FAILED_ATTEMPTS &&
        row.age < OTP_RESEND_SECONDS
      ) {
        return {
          kind: 'waiting' as const,
          expiresIn: Math.max(1, Math.ceil(OTP_TTL_SECONDS - row.age)),
          resendAfter: Math.max(1, Math.ceil(OTP_RESEND_SECONDS - row.age)),
        };
      }
      const [window]: { mails: number; wait: number }[] = await manager.query(
        `SELECT count(*)::int AS mails,
           coalesce(ceil($2 - extract(epoch FROM clock_timestamp() - min(created_at))), 0)::int AS wait
         FROM transfer_otps
         WHERE user_id = $1 AND created_at > clock_timestamp() - make_interval(secs => $2)`,
        [request.userId, OTP_MAIL_WINDOW_SECONDS],
      );
      if (window.mails >= OTP_MAX_MAILS)
        return { kind: 'limited' as const, wait: Math.max(1, window.wait) };
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const [{ id }]: { id: string }[] = await manager.query(
        `INSERT INTO transfer_otps (user_id, idem_key, request_hash, code_hash, expires_at)
         VALUES ($1, $2, $3, $4, clock_timestamp() + make_interval(secs => $5)) RETURNING id`,
        [
          request.userId,
          request.idempotencyKey,
          request.requestHash,
          this.hash(request, code),
          OTP_TTL_SECONDS,
        ],
      );
      await this.record(manager, request, customerId, 'transfer_otp.issued', window.mails + 1);
      const numbers = await this.numbers.numbersOf(manager, [request.toAccountId]);
      return { kind: 'send' as const, id, code, to: numbers.get(request.toAccountId) };
    });

    if (issued.kind === 'limited') {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.TRANSACTION_OTP_LIMITED,
        message: 'Too many codes requested',
        retryAfterSeconds: issued.wait,
      });
    }
    if (issued.kind === 'send') {
      await this.send(email, issued.id, issued.code, issued.to, request.amount);
    }
    throw new UnprocessableEntityException({
      errorCode: ErrorCode.TRANSACTION_OTP_REQUIRED,
      message: 'Enter the code sent to your email',
      sentTo: maskEmail(email),
      expiresInSeconds: issued.kind === 'waiting' ? issued.expiresIn : OTP_TTL_SECONDS,
      resendAfterSeconds: issued.kind === 'waiting' ? issued.resendAfter : OTP_RESEND_SECONDS,
    });
  }

  private async email(sub: string): Promise<string> {
    try {
      return await this.directory.emailOf(sub);
    } catch (error) {
      this.logger.warn({ error: (error as Error).name }, 'Cannot read the email of a customer');
      throw new TemporarilyBusyError('The code cannot be sent right now', 'db_unavailable');
    }
  }

  private async send(
    email: string,
    rowId: string,
    code: string,
    toAccountNumber: string | undefined,
    amount: Money,
  ): Promise<void> {
    const pretty = formatMoney(amount).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    const destination = toAccountNumber ? ` đến tài khoản ****${toAccountNumber.slice(-4)}` : '';
    try {
      await this.mailer.send({
        to: email,
        subject: 'Mã xác nhận chuyển tiền',
        text: [
          `Mã xác nhận của bạn: ${code}`,
          `Lệnh chuyển ${pretty} VND${destination}.`,
          `Mã hết hạn sau ${OTP_TTL_SECONDS / 60} phút. Không chia sẻ mã này với bất kỳ ai.`,
          'Nếu bạn không thực hiện lệnh này, hãy liên hệ ngân hàng ngay.',
        ].join('\n'),
      });
    } catch (error) {
      // The code never arrived: retire it, so the next try mails at once instead of waiting.
      await this.tx.run(manager =>
        manager.query('UPDATE transfer_otps SET expires_at = clock_timestamp() WHERE id = $1', [
          rowId,
        ]),
      );
      this.logger.warn({ error: (error as Error).name }, 'Cannot send the transfer code');
      throw new TemporarilyBusyError('The code cannot be sent right now', 'db_unavailable');
    }
  }

  private async lockCustomer(manager: EntityManager, userId: string): Promise<string> {
    const [row]: { id: string }[] = await manager.query(
      'SELECT id FROM customers WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    if (!row) throw new Error('A transfer caller has no customer profile');
    return row.id;
  }

  private record(
    manager: EntityManager,
    request: OtpRequest,
    customerId: string,
    action: 'transfer_otp.issued' | 'transfer_otp.rejected',
    count: number,
  ) {
    return this.audit.record(manager, {
      actor: request.userId,
      role: 'customer',
      action,
      outcome: action === 'transfer_otp.issued' ? 'SUCCESS' : 'REJECTED',
      target: { type: 'customer', id: customerId },
      correlationId: request.correlationId,
      metadata: { id: customerId, count },
    });
  }

  private hash(request: OtpRequest, code: string): Buffer {
    const deployed = ['staging', 'production'].includes(process.env.NODE_ENV ?? '');
    const key = this.idCard?.hmacKey ?? (deployed ? undefined : DEVELOPMENT_ID_CARD_HMAC_KEY);
    if (!key) throw new Error('ID_CARD_HMAC_KEY is not configured');
    return createHmac('sha256', key)
      .update(`transfer-otp:v1:${request.userId}:${request.idempotencyKey}:${code}`)
      .digest();
  }
}

/** `nguyenvana@example.com` → `n***@example.com`: enough to recognise the mailbox, not to learn it. */
export function maskEmail(email: string): string {
  const at = email.indexOf('@');
  return at < 1 ? '***' : `${email[0]}***${email.slice(at)}`;
}
