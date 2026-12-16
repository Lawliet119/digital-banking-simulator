import {
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import type { EntityManager } from 'typeorm';
import { ErrorCode } from '@common/errors/error-code.enum';
import { maskedOwner } from '@common/pii';

export type ApprovalKind = 'DEPOSIT' | 'UNLOCK' | 'RISK_CONFIG';
export type ApprovalStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

/** One row of `approval_requests` (maker-checker), as the service reads it under its row lock. */
export interface ApprovalRow {
  id: string;
  kind: ApprovalKind;
  /** `''` for a RISK_CONFIG request, which names no account (the column is NULL). */
  accountId: string;
  amount: string | null;
  reason: string | null;
  /** RISK_CONFIG only: the validated configuration waiting to become a version. */
  payload: unknown;
  status: ApprovalStatus;
  makerUserId: string;
  checkerUserId: string | null;
  decidedAt: Date | null;
  transferId: string | null;
  createdAt: Date;
}

const COLUMNS = `id, kind, COALESCE(account_id::text, '') AS "accountId", amount::text AS amount, reason, payload, status,
  maker_user_id AS "makerUserId", checker_user_id AS "checkerUserId", decided_at AS "decidedAt",
  transfer_id AS "transferId", created_at AS "createdAt"`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What the staff see of a request: who filed it, for which account and owner, and what is asked. */
export class ApprovalRequestDto {
  @ApiProperty({ format: 'uuid', example: '5b1f6c2e-8a3d-4e7f-9c21-0d4b6a8e1f37' })
  id!: string;
  @ApiProperty({ enum: ['UNLOCK'], example: 'UNLOCK' })
  kind!: 'UNLOCK';
  @ApiProperty({ enum: ['PENDING', 'APPROVED', 'REJECTED'], example: 'PENDING' })
  status!: ApprovalStatus;
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  accountId!: string;
  @ApiProperty({ type: String, nullable: true, pattern: '^[0-9]{12}$', example: '100000000001' })
  accountNumber!: string | null;
  @ApiProperty({ type: String, nullable: true, example: 'Nguyễn ••• Anh' })
  ownerName!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'Always null for an UNLOCK',
  })
  amount!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'UNLOCK only: the reason the maker typed',
  })
  reason!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    example: null,
    description: 'UNLOCK only: the code of the current lock',
  })
  lockReason!: string | null;
  @ApiProperty({
    example: false,
    description: 'The caller filed this request, so the caller may not decide it',
  })
  mine!: boolean;
  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-14T02:30:00.000Z' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true, example: null })
  decidedAt!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    example: null,
    description: 'Always null for an UNLOCK',
  })
  transferId!: string | null;
}

export class ApprovalListDto {
  @ApiProperty({ type: [ApprovalRequestDto] })
  items!: ApprovalRequestDto[];
}

/** 202 answer of an unlock or a risk configuration that now waits for a second operator. */
export class PendingApprovalDto {
  @ApiProperty({ enum: ['PENDING_APPROVAL'], example: 'PENDING_APPROVAL' })
  status!: 'PENDING_APPROVAL';
  @ApiProperty({ format: 'uuid', example: '5b1f6c2e-8a3d-4e7f-9c21-0d4b6a8e1f37' })
  approvalId!: string;
}

/** A risk configuration waiting for, or decided by, a second admin. */
export class RiskConfigApprovalDto {
  @ApiProperty({ format: 'uuid', example: '5b1f6c2e-8a3d-4e7f-9c21-0d4b6a8e1f37' })
  id!: string;
  @ApiProperty({ enum: ['PENDING', 'APPROVED', 'REJECTED'], example: 'PENDING' })
  status!: ApprovalStatus;
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { mode: 'model_only', thresholds: { medium: 40, high: 70 } },
  })
  config!: Record<string, unknown>;
  @ApiProperty({
    example: false,
    description: 'The caller filed this request, so may not decide it',
  })
  mine!: boolean;
  @ApiProperty({ type: String, format: 'date-time', example: '2026-12-14T02:30:00.000Z' })
  createdAt!: string;
  @ApiProperty({ type: String, format: 'date-time', nullable: true, example: null })
  decidedAt!: string | null;
  @ApiProperty({
    type: Number,
    nullable: true,
    example: null,
    description: 'Approved only: the version it became',
  })
  version!: number | null;
}

export class RiskConfigApprovalListDto {
  @ApiProperty({ type: [RiskConfigApprovalDto] })
  items!: RiskConfigApprovalDto[];
}

export function parseApprovalId(raw: string): string {
  if (typeof raw !== 'string' || !UUID.test(raw.trim())) {
    throw new NotFoundException('Approval request not found');
  }
  return raw.trim().toLowerCase();
}

/**
 * The table of maker-checker requests. Every write goes through here so the four-eyes rule reads
 * the same in the service and in the database (`approval_requests_four_eyes`).
 */
@Injectable()
export class ApprovalRequestStore {
  async insert(
    manager: EntityManager,
    request: {
      kind: 'UNLOCK';
      accountId: string;
      amount: string | null;
      reason: string | null;
      makerUserId: string;
    },
  ): Promise<ApprovalRow> {
    const [row]: ApprovalRow[] = await manager.query(
      `INSERT INTO approval_requests (kind, account_id, amount, reason, maker_user_id)
       VALUES ($1, $2::uuid, $3::bigint, $4, $5::uuid) RETURNING ${COLUMNS}`,
      [request.kind, request.accountId, request.amount, request.reason, request.makerUserId],
    );
    return row;
  }

  /**
   * A risk configuration waiting for a second admin. The same admin sending the same configuration again
   * (a retry, a double click) gets the request already filed, not a second one.
   */
  async insertRiskConfig(
    manager: EntityManager,
    request: { payload: unknown; makerUserId: string },
  ): Promise<{ id: string; created: boolean }> {
    const json = JSON.stringify(request.payload);
    const [existing]: { id: string }[] = await manager.query(
      `SELECT id FROM approval_requests
       WHERE kind = 'RISK_CONFIG' AND status = 'PENDING' AND maker_user_id = $1::uuid AND payload = $2::jsonb
       LIMIT 1`,
      [request.makerUserId, json],
    );
    if (existing) return { id: existing.id, created: false };
    const [row]: { id: string }[] = await manager.query(
      `INSERT INTO approval_requests (kind, payload, maker_user_id)
       VALUES ('RISK_CONFIG', $1::jsonb, $2::uuid) RETURNING id`,
      [json, request.makerUserId],
    );
    return { id: row.id, created: true };
  }

  /** Risk configuration requests, pending first (oldest first), then the latest decided ones. */
  async listRiskConfig(
    manager: EntityManager,
    callerUserId: string,
    limit = 50,
  ): Promise<RiskConfigApprovalDto[]> {
    const rows: {
      id: string;
      status: ApprovalStatus;
      payload: Record<string, unknown>;
      makerUserId: string;
      createdAt: Date;
      decidedAt: Date | null;
      riskRuleVersion: number | null;
    }[] = await manager.query(
      `SELECT id, status, payload, maker_user_id AS "makerUserId", created_at AS "createdAt",
              decided_at AS "decidedAt", risk_rule_version AS "riskRuleVersion"
       FROM approval_requests WHERE kind = 'RISK_CONFIG'
       ORDER BY (status = 'PENDING') DESC,
                CASE WHEN status = 'PENDING' THEN created_at END ASC,
                decided_at DESC NULLS LAST, id
       LIMIT $1`,
      [limit],
    );
    return rows.map(row => ({
      id: row.id,
      status: row.status,
      config: row.payload,
      mine: row.makerUserId.toLowerCase() === callerUserId.toLowerCase(),
      createdAt: row.createdAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      version: row.riskRuleVersion,
    }));
  }

  /** The kind of a request, read without a lock (the decision locks it again). */
  async kindOf(manager: EntityManager, id: string): Promise<ApprovalKind | undefined> {
    const [row]: { kind: ApprovalKind }[] = await manager.query(
      'SELECT kind FROM approval_requests WHERE id = $1::uuid',
      [id],
    );
    return row?.kind;
  }

  /** The pending unlock of an account, if any (at most one: `approval_requests_one_pending_unlock`). */
  async pendingUnlock(manager: EntityManager, accountId: string): Promise<ApprovalRow | undefined> {
    const [row]: ApprovalRow[] = await manager.query(
      `SELECT ${COLUMNS} FROM approval_requests
       WHERE kind = 'UNLOCK' AND account_id = $1::uuid AND status = 'PENDING'`,
      [accountId],
    );
    return row;
  }

  /**
   * Locks one request for a decision, and refuses what may not be decided: unknown (404),
   * already decided (409 APPROVAL_ALREADY_DECIDED), filed by the caller (422 APPROVAL_SELF_DECISION).
   */
  async lockForDecision(
    manager: EntityManager,
    id: string,
    checkerUserId: string,
  ): Promise<ApprovalRow> {
    const [row]: ApprovalRow[] = await manager.query(
      `SELECT ${COLUMNS} FROM approval_requests WHERE id = $1::uuid FOR UPDATE`,
      [id],
    );
    if (!row) throw new NotFoundException('Approval request not found');
    if (row.status !== 'PENDING') {
      throw new ConflictException({
        errorCode: ErrorCode.APPROVAL_ALREADY_DECIDED,
        message: 'This request was already decided',
      });
    }
    if (row.makerUserId.toLowerCase() === checkerUserId.toLowerCase()) {
      throw new UnprocessableEntityException({
        errorCode: ErrorCode.APPROVAL_SELF_DECISION,
        message: 'The operator who filed a request cannot decide it',
      });
    }
    return row;
  }

  async decide(
    manager: EntityManager,
    id: string,
    decision: {
      status: 'APPROVED' | 'REJECTED';
      checkerUserId: string;
      transferId?: string;
      riskRuleVersion?: number;
    },
  ): Promise<Date> {
    const [rows]: [{ decidedAt: Date }[], number] = await manager.query(
      `UPDATE approval_requests
       SET status = $2, checker_user_id = $3::uuid, decided_at = clock_timestamp(), transfer_id = $4::uuid,
           risk_rule_version = $5::int
       WHERE id = $1::uuid RETURNING decided_at AS "decidedAt"`,
      [
        id,
        decision.status,
        decision.checkerUserId,
        decision.transferId ?? null,
        decision.riskRuleVersion ?? null,
      ],
    );
    return rows[0].decidedAt;
  }

  /**
   * Unlock requests for the operator queue: pending first (oldest first), then the latest decided ones;
   * at most `limit`. DEPOSIT rows from before ADR-25 stay in the table and are not listed.
   */
  async list(
    manager: EntityManager,
    callerUserId: string,
    limit = 50,
  ): Promise<ApprovalRequestDto[]> {
    const rows: (ApprovalRow & {
      accountNumber: string | null;
      ownerName: string | null;
      lockReason: string | null;
    })[] = await manager.query(
      `SELECT r.id, r.kind, r.account_id AS "accountId", r.amount::text AS amount, r.reason, r.status,
              r.maker_user_id AS "makerUserId", r.decided_at AS "decidedAt", r.transfer_id AS "transferId",
              r.created_at AS "createdAt", a.account_number AS "accountNumber", c.full_name AS "ownerName",
              a.lock_reason AS "lockReason"
       FROM approval_requests r
       JOIN accounts a ON a.id = r.account_id
       LEFT JOIN customers c ON c.id = a.customer_id
       WHERE r.kind = 'UNLOCK'
       ORDER BY (r.status = 'PENDING') DESC,
                CASE WHEN r.status = 'PENDING' THEN r.created_at END ASC,
                r.decided_at DESC NULLS LAST, r.id
       LIMIT $1`,
      [limit],
    );
    return rows.map(row => ({
      id: row.id,
      kind: 'UNLOCK' as const,
      status: row.status,
      accountId: row.accountId,
      accountNumber: row.accountNumber,
      ownerName: maskedOwner(row.ownerName),
      amount: row.amount,
      reason: row.reason,
      lockReason: row.lockReason,
      mine: row.makerUserId.toLowerCase() === callerUserId.toLowerCase(),
      createdAt: row.createdAt.toISOString(),
      decidedAt: row.decidedAt?.toISOString() ?? null,
      transferId: row.transferId,
    }));
  }
}
