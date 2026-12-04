import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Allow } from 'class-validator';
import { TransactionService } from '@database/transaction.service';
import { AuditReason, AuditService } from '@modules/audit';
import {
  OperatorAccountStatusBodyDto,
  fingerprintReason,
  parseAccountUuid,
  parseStatusReason,
} from './operator-account-status.dto';

/** ISO 8601 with a time zone (Z or ±hh:mm): a local time without a zone is ambiguous for a deadline. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

/** Body of `.../deferred-credit/enable`: the reason, and optionally the start and end of the donation drive. */
export class OperatorDeferredCreditBodyDto extends OperatorAccountStatusBodyDto {
  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-01T00:00:00Z',
    description:
      'Start of the donation drive: the fund pages count transfers from then on. Must precede availableAt. Absent keeps the current value, null clears it. ISO 8601 with a time zone.',
  })
  @Allow()
  opensAt?: unknown;

  @ApiPropertyOptional({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-31T17:00:00Z',
    description:
      'End of the donation drive. Before it a transfer out of the account is FUND_NOT_AVAILABLE; transfers into it are always accepted, but the fund pages do not count those from then on. Absent keeps the current value, null clears it. ISO 8601 with a time zone.',
  })
  @Allow()
  availableAt?: unknown;
}

/** A drive time: `undefined` = keep, `null` = clear, a Date = set. */
type DriveTime = Date | null | undefined;

function parseDriveTime(field: string, raw: unknown): DriveTime {
  if (raw === undefined || raw === null) return raw;
  if (typeof raw !== 'string' || !ISO_WITH_ZONE.test(raw) || Number.isNaN(Date.parse(raw))) {
    throw new BadRequestException({
      errors: [`${field} must be an ISO 8601 date-time with a time zone, or null`],
    });
  }
  return new Date(raw);
}

/** The reason, and the start and end of the drive. */
export function parseDeferredCreditBody(
  rawBody: unknown,
  enabled: boolean,
): { reason: string; opensAt: DriveTime; availableAt: DriveTime } {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return { reason: parseStatusReason(rawBody), opensAt: undefined, availableAt: undefined };
  }
  const { opensAt, availableAt, ...rest } = rawBody as Record<string, unknown>;
  const reason = parseStatusReason(rest);
  // The validation pipe hands over a DTO instance, whose declared fields exist as undefined.
  if (!enabled && (opensAt !== undefined || availableAt !== undefined)) {
    throw new BadRequestException({ errors: ['unknown property in request body'] });
  }
  return {
    reason,
    opensAt: parseDriveTime('opensAt', opensAt),
    availableAt: parseDriveTime('availableAt', availableAt),
  };
}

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

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-01T00:00:00.000Z',
    description: 'Start of the donation drive, or null when none is set',
  })
  opensAt!: string | null;

  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    example: '2026-12-31T17:00:00.000Z',
    description: 'End of the donation drive, or null when none is set',
  })
  availableAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time', example: '2026-11-29T05:10:00.123Z' })
  updatedAt!: string;
}

interface AccountRow {
  id: string;
  type: 'CHECKING' | 'SAVINGS';
  status: 'ACTIVE' | 'LOCKED';
  deferredCredit: boolean;
  opensAt: Date | null;
  availableAt: Date | null;
  updatedAt: Date;
}

const SELECT_FOR_UPDATE_SQL = `
SELECT a.id, a.type, a.status, a.deferred_credit AS "deferredCredit",
  a.funds_open_at AS "opensAt", a.funds_available_at AS "availableAt", a.updated_at AS "updatedAt"
FROM accounts a
JOIN customers c ON c.id = a.customer_id
WHERE a.id = $1::uuid
FOR NO KEY UPDATE OF a`;

const UPDATE_SQL = `
UPDATE accounts SET deferred_credit = $2, funds_open_at = $3, funds_available_at = $4,
  updated_at = clock_timestamp()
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
    const { reason, ...requested } = parseDeferredCreditBody(rawBody, enabled);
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
      // Switching back to an ordinary account ends the drive rule with it.
      const next = (asked: DriveTime, current: Date | null) =>
        enabled ? (asked === undefined ? current : asked) : null;
      const opensAt = next(requested.opensAt, row.opensAt);
      const availableAt = next(requested.availableAt, row.availableAt);
      if (opensAt && availableAt && opensAt >= availableAt) {
        throw new BadRequestException({ errors: ['opensAt must precede availableAt'] });
      }
      if (
        row.deferredCredit !== enabled ||
        row.opensAt?.getTime() !== opensAt?.getTime() ||
        row.availableAt?.getTime() !== availableAt?.getTime()
      ) {
        // The pg driver answers an UPDATE ... RETURNING as [rows, affectedCount].
        const [rows] = await manager.query<[{ updatedAt: Date }[], number]>(UPDATE_SQL, [
          id,
          enabled,
          opensAt,
          availableAt,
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
        opensAt: opensAt?.toISOString() ?? null,
        availableAt: availableAt?.toISOString() ?? null,
        updatedAt: updatedAt.toISOString(),
      };
    });
  }
}
