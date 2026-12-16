import { ErrorCode } from '@common/errors/error-code.enum';
import type { AuditAction, AuditActorRole, AuditTargetType } from './audit.registry';

export type AuditOutcome = 'SUCCESS' | 'REJECTED' | 'DENIED';

export interface AuditTarget {
  type: AuditTargetType;
  id: string;
}

/**
 * Audit-only reason codes for denials and operator administrative actions that have no matching
 * `ErrorCode` (a transfer/deposit business rejection). Extend only when a caller needs to branch on
 * it, same rule as `ErrorCode`.
 */
export enum AuditReason {
  NOT_OWNER = 'NOT_OWNER',
  NO_PERMISSION = 'NO_PERMISSION',
  OPERATOR_LOCK = 'OPERATOR_LOCK',
  OPERATOR_UNLOCK = 'OPERATOR_UNLOCK',
  SUSPICIOUS_ACTIVITY = 'SUSPICIOUS_ACTIVITY',
  CONFIRMED_FRAUD = 'CONFIRMED_FRAUD',
  CUSTOMER_REQUEST = 'CUSTOMER_REQUEST',
  COMPLIANCE_HOLD = 'COMPLIANCE_HOLD',
  /** ADR-26: a lock until the checker of a `fraud-review` run has decided. */
  UNDER_REVIEW = 'UNDER_REVIEW',
  FRAUD_FALSE_POSITIVE = 'FRAUD_FALSE_POSITIVE',
  /** ADR-17: deferred credit switched on or off; the operator's note is only fingerprinted. */
  OPERATOR_DEFERRED_CREDIT = 'OPERATOR_DEFERRED_CREDIT',
}

/**
 * How a fraud flag left OPEN (BL-467, `fraud_flags.closed_by_action`): reviewed from its own page, or closed
 * with every open flag of an account locked for `CONFIRMED_FRAUD`, or of a dismissed graph alert.
 */
export const FLAG_CLOSED_BY = ['REVIEW', 'ACCOUNT_LOCK', 'RING_DISMISS'] as const;
export type FlagClosedBy = (typeof FLAG_CLOSED_BY)[number];

/**
 * Only id, a closed reason code and a count — never a free-text description, name or email.
 * `reason` is a closed registry (`ErrorCode` or `AuditReason`), not a string, so a caller cannot
 * smuggle PII through it the way a free-text field would allow.
 */
export interface AuditMetadata {
  id?: string;
  reason?: ErrorCode | AuditReason;
  count?: number;
  /** `fraud_flag.review` only: how the flag was closed. A closed set, like `reason`. */
  closedBy?: FlagClosedBy;
}

export interface AuditRecordInput {
  /** `users.id`, not the Cognito `sub`. `null` for a system/worker action with no logged-in user. */
  actor: string | null;
  /** From the closed registry in `audit.registry.ts` (derived from `cognito:groups`, or `worker`). */
  role: AuditActorRole;
  /** From the closed registry in `audit.registry.ts`: a typo is a compile error. */
  action: AuditAction;
  outcome: AuditOutcome;
  target: AuditTarget;
  correlationId: string;
  metadata?: AuditMetadata;
}

/** Thrown by the metadata guard. Message is fixed and never echoes the rejected value. */
export class AuditMetadataError extends Error {
  constructor() {
    super('audit metadata chứa field hoặc giá trị không hợp lệ');
    this.name = 'AuditMetadataError';
  }
}

/** Thrown by the target guard when `target.id` does not fit its `target.type` (BL-019). Fixed message, never the value. */
export class AuditTargetError extends Error {
  constructor() {
    super('audit target có id không đúng định dạng của target.type');
    this.name = 'AuditTargetError';
  }
}

/**
 * Thrown by `recordDenied()` when called from inside another already-open transaction (DBS-56
 * vòng 2, F-2) — a deadlock retry would otherwise insert the DENIED row twice. Message is fixed
 * and never echoes input, same pattern as `AuditMetadataError`.
 */
export class NestedTransactionError extends Error {
  constructor() {
    super('recordDenied() không được gọi khi đang có transaction khác đang mở');
    this.name = 'NestedTransactionError';
  }
}
