import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { idCardConfig } from '@config/id-card.config';
import { piiConfig } from '@config/pii.config';
import {
  DEVELOPMENT_ID_CARD_HMAC_KEY,
  DEVELOPMENT_PII_ENCRYPTION_KEY,
} from '@config/validation.schema';
import { TransactionService } from '@database/transaction.service';
import { ErrorCode } from '@common/errors/error-code.enum';
import { PgErrorCode } from '@common/utils/pg-error.util';
import { createPiiCipher, type PiiCipher } from '@common/pii';
import { AuditService, type AuditAction } from '@modules/audit';
import { CustomerProfileDto } from './customer-profile.dto';
import { parseIdCardQr, type IdCard, type IdCardProblem } from '@common/id-card/id-card';
import { normalizePhoneNumber } from '@common/id-card/phone-number';
import { TransactionPinService } from './transaction-pin.service';
import { parseAccountUuid } from './operator-account-status.dto';
import type { IdNumberRevealDto } from './operator-account-search.dto';

interface ProfileRow {
  id: string;
  fullName: string;
  gender: 'MALE' | 'FEMALE' | null;
  idIssuedOn: string | null;
  idNumberLast4: string | null;
  piiDek: Buffer | null;
  piiData: Buffer | null;
  verifiedAt: Date | null;
  hasTransactionPin: boolean;
  createdAt: Date;
}

/** The fields sealed together in `customers.pii_data` (ADR-23). */
interface CustomerPii {
  dateOfBirth: string | null;
  permanentAddress: string | null;
  phoneNumber: string | null;
  /** The whole ID number; absent in blocks sealed before it was kept. Never part of the profile DTO. */
  idNumber?: string;
}

const COLUMNS = `id, full_name AS "fullName", gender,
  to_char(id_issued_on, 'YYYY-MM-DD') AS "idIssuedOn", id_number_last4 AS "idNumberLast4",
  pii_dek AS "piiDek", pii_data AS "piiData", verified_at AS "verifiedAt",
  pin_hash IS NOT NULL AS "hasTransactionPin", created_at AS "createdAt"`;
const SELECT_PROFILE = `SELECT ${COLUMNS} FROM customers WHERE user_id = $1`;
const ID_NUMBER_UNIQUE = 'customers_id_number_hmac_key';

/** Today's calendar day in Vietnam (UTC+7, no daylight saving), `YYYY-MM-DD`. */
export function vietnamToday(now = Date.now()): string {
  return new Date(now + 7 * 3_600_000).toISOString().slice(0, 10);
}

const PROBLEM: Record<IdCardProblem['kind'], { errorCode: ErrorCode; message: string }> = {
  UNREADABLE: { errorCode: ErrorCode.ID_CARD_UNREADABLE, message: 'Not an ID card QR' },
  INVALID: {
    errorCode: ErrorCode.ID_CARD_INVALID,
    message: 'A field of the ID card breaks a rule',
  },
  UNDERAGE: { errorCode: ErrorCode.ID_CARD_UNDERAGE, message: 'The card holder is under 18' },
};

@Injectable()
export class CustomerProfileService {
  private readonly cipher: PiiCipher;

  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    private readonly pin: TransactionPinService,
    // Optional: test harnesses that assemble AccountsModule without the config group get the public
    // development key, never in a deployed environment (validateEnv requires the key there anyway).
    @Optional()
    @Inject(idCardConfig.KEY)
    private readonly idCard?: ConfigType<typeof idCardConfig>,
    @Optional()
    @Inject(piiConfig.KEY)
    pii?: ConfigType<typeof piiConfig>,
  ) {
    const deployed = ['staging', 'production'].includes(process.env.NODE_ENV ?? '');
    this.cipher = createPiiCipher(
      pii ?? { encryptionKey: deployed ? undefined : DEVELOPMENT_PII_ENCRYPTION_KEY },
    );
  }

  /**
   * Sign-up: creates the profile from the ID card QR, or returns the caller's existing profile
   * unchanged. An existing profile is returned before the body is checked, so repeating the call
   * after a success (a lost answer) is harmless.
   */
  async createOrGet(
    userId: string,
    input: { idCardQr: string; phoneNumber: string; transactionPin: string },
    correlationId: string,
  ): Promise<CustomerProfileDto> {
    const existing = await this.readOwn(userId, correlationId);
    if (existing) return this.response(existing, userId);

    const card = this.readCard(input.idCardQr);
    const phone = normalizePhoneNumber(input.phoneNumber);
    if (!phone) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.PHONE_NUMBER_INVALID,
        message: 'Not a Vietnamese mobile number',
      });
    }
    const hmac = this.hmac(card.idNumber);
    // ADR-18: refuse a weak PIN before anything is written; the birth date comes from the card.
    const pinHash = this.pin.hashForSignUp(userId, input.transactionPin, card.dateOfBirth);
    // Sealed before the transaction: with KMS this is a network call that must not hold a connection.
    const pii: CustomerPii = {
      dateOfBirth: card.dateOfBirth,
      permanentAddress: card.permanentAddress,
      phoneNumber: phone,
      idNumber: card.idNumber,
    };
    const sealed = await this.cipher.seal(userId.toLowerCase(), pii);

    try {
      const created = await this.tx.run(async manager => {
        const inserted: ProfileRow[] = await manager.query(
          `INSERT INTO customers (user_id, full_name, gender, id_issued_on, id_number_hmac,
             id_number_last4, verified_at, pin_hash, pii_dek, pii_data)
           VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9)
           ON CONFLICT (user_id) DO NOTHING
           RETURNING ${COLUMNS}`,
          [
            userId,
            card.fullName,
            card.gender,
            card.issuedOn,
            hmac,
            card.idNumber.slice(-4),
            pinHash,
            sealed.dek,
            sealed.data,
          ],
        );
        // Lost a race with our own second request: a separate statement sees the winner.
        const rows: ProfileRow[] = inserted.length
          ? inserted
          : await manager.query(SELECT_PROFILE, [userId]);
        const profile = rows[0];
        if (!profile) throw new Error('Customer conflict resolved without a profile');
        await this.record(
          manager,
          userId,
          profile.id,
          correlationId,
          inserted.length ? 'customer.created' : 'customer.read',
        );
        return profile;
      });
      return await this.response(created, userId);
    } catch (error) {
      if (violates(error, ID_NUMBER_UNIQUE)) {
        // Two first requests of the SAME user race: PostgreSQL may report the card index before the
        // user_id arbiter. The winner's profile is then ours, so answer as a replay would.
        const own = await this.readOwn(userId, correlationId);
        if (own) return this.response(own, userId);
        throw new ConflictException({
          errorCode: ErrorCode.ID_CARD_ALREADY_USED,
          message: 'This ID card already belongs to another customer',
        });
      }
      throw error;
    }
  }

  async get(userId: string, correlationId: string): Promise<CustomerProfileDto> {
    const row = await this.readOwn(userId, correlationId);
    if (!row) throw new NotFoundException('Customer profile not found');
    return this.response(row, userId);
  }

  /**
   * The whole ID number of one account's owner, for an operator. The row is read and the audit row
   * (`pii.id_number.reveal`, target = the account, never the number) written in one transaction;
   * the block is opened only after it commits, so no audit means no number, and no database
   * connection waits for KMS. Unknown account and SYSTEM account answer the same 404.
   */
  async revealIdNumber(
    operatorId: string,
    rawAccountId: string,
    correlationId: string,
  ): Promise<IdNumberRevealDto> {
    const accountId = parseAccountUuid(rawAccountId);
    const row = await this.tx.run(async manager => {
      const [found]: { userId: string; piiDek: Buffer | null; piiData: Buffer | null }[] =
        await manager.query(
          `SELECT c.user_id AS "userId", c.pii_dek AS "piiDek", c.pii_data AS "piiData"
           FROM accounts a JOIN customers c ON c.id = a.customer_id WHERE a.id = $1::uuid`,
          [accountId],
        );
      if (!found) throw new NotFoundException('Account not found');
      await this.audit.record(manager, {
        actor: operatorId,
        role: 'operator',
        action: 'pii.id_number.reveal',
        outcome: 'SUCCESS',
        target: { type: 'account', id: accountId },
        correlationId,
      });
      return found;
    });
    const pii = await this.open(row.userId, row.piiDek, row.piiData);
    return { accountId, idNumber: pii?.idNumber ?? null };
  }

  private async open(
    userId: string,
    dek: Buffer | null,
    data: Buffer | null,
  ): Promise<CustomerPii | undefined> {
    if (!dek || !data) return undefined;
    return this.cipher.open<CustomerPii>(userId.toLowerCase(), { dek, data });
  }

  /** The caller's profile with its read audit, or undefined (and no audit) when there is none. */
  private readOwn(userId: string, correlationId: string): Promise<ProfileRow | undefined> {
    return this.tx.run(async manager => {
      const rows: ProfileRow[] = await manager.query(SELECT_PROFILE, [userId]);
      if (!rows[0]) return undefined;
      await this.record(manager, userId, rows[0].id, correlationId, 'customer.read');
      return rows[0];
    });
  }

  private readCard(qr: string): IdCard {
    const result = parseIdCardQr(qr, vietnamToday());
    if (result.ok) return result.card;
    const { problem } = result;
    throw new UnprocessableEntityException({
      ...PROBLEM[problem.kind],
      ...(problem.kind === 'INVALID' ? { field: problem.field } : {}),
    });
  }

  private hmac(idNumber: string): Buffer {
    const deployed = ['staging', 'production'].includes(process.env.NODE_ENV ?? '');
    const key = this.idCard?.hmacKey ?? (deployed ? undefined : DEVELOPMENT_ID_CARD_HMAC_KEY);
    if (!key) throw new Error('ID_CARD_HMAC_KEY is not configured');
    return createHmac('sha256', key).update(idNumber).digest();
  }

  private record(
    manager: EntityManager,
    userId: string,
    id: string,
    correlationId: string,
    action: AuditAction,
  ) {
    return this.audit.record(manager, {
      actor: userId,
      role: 'customer',
      action,
      outcome: 'SUCCESS',
      target: { type: 'customer', id },
      correlationId,
      metadata: { id },
    });
  }

  /** Opens the sealed fields; a row with none (made before sign-up by ID card) shows them as null. */
  private async response(row: ProfileRow, userId: string): Promise<CustomerProfileDto> {
    const pii = await this.open(userId, row.piiDek, row.piiData);
    return {
      id: row.id,
      fullName: row.fullName,
      dateOfBirth: pii?.dateOfBirth ?? null,
      gender: row.gender,
      permanentAddress: pii?.permanentAddress ?? null,
      idIssuedOn: row.idIssuedOn,
      idNumberLast4: row.idNumberLast4,
      phoneNumber: pii?.phoneNumber ?? null,
      verifiedAt: row.verifiedAt ? row.verifiedAt.toISOString() : null,
      hasTransactionPin: row.hasTransactionPin,
      createdAt: row.createdAt.toISOString(),
    };
  }
}

/** A unique violation of `constraint`, wherever TypeORM put the driver's error. */
function violates(error: unknown, constraint: string): boolean {
  for (let current: unknown = error; current;) {
    const e = current as {
      code?: string;
      constraint?: string;
      driverError?: unknown;
      cause?: unknown;
    };
    if (e.code === PgErrorCode.UNIQUE_VIOLATION && e.constraint === constraint) return true;
    current = e.driverError ?? e.cause;
  }
  return false;
}
