import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Allow } from 'class-validator';
import { AuditReason } from '@modules/audit';

export const MAX_REASON_LENGTH = 200;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONE_SURROGATE_PATTERN = /[\uD800-\uDFFF]/;

const KNOWN_LOCK_REASONS: ReadonlyMap<string, AuditReason> = new Map<string, AuditReason>([
  [AuditReason.CONFIRMED_FRAUD, AuditReason.CONFIRMED_FRAUD],
  [AuditReason.SUSPICIOUS_ACTIVITY, AuditReason.SUSPICIOUS_ACTIVITY],
  [AuditReason.CUSTOMER_REQUEST, AuditReason.CUSTOMER_REQUEST],
  [AuditReason.COMPLIANCE_HOLD, AuditReason.COMPLIANCE_HOLD],
  [AuditReason.OPERATOR_LOCK, AuditReason.OPERATOR_LOCK],
]);

const KNOWN_UNLOCK_REASONS: ReadonlyMap<string, AuditReason> = new Map<string, AuditReason>([
  [AuditReason.CUSTOMER_REQUEST, AuditReason.CUSTOMER_REQUEST],
  [AuditReason.COMPLIANCE_HOLD, AuditReason.COMPLIANCE_HOLD],
  [AuditReason.OPERATOR_UNLOCK, AuditReason.OPERATOR_UNLOCK],
]);

function invalid(message: string): never {
  throw new BadRequestException({ errors: [message] });
}

/**
 * Request body for `POST /v1/operator/accounts/{id}/lock` and `/unlock`.
 * `@Allow()` lets the global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })`
 * keep `reason` while rejecting unknown properties; `parseStatusReason` enforces the full contract.
 */
export class OperatorAccountStatusBodyDto {
  @ApiProperty({
    type: String,
    minLength: 1,
    maxLength: MAX_REASON_LENGTH,
    example: 'CONFIRMED_FRAUD',
    description:
      'Reason code (CONFIRMED_FRAUD, SUSPICIOUS_ACTIVITY, CUSTOMER_REQUEST, COMPLIANCE_HOLD, OPERATOR_LOCK, OPERATOR_UNLOCK) or operator note (1..200 chars after NFC+trim, no control characters). Never exposed in outbox events or customer responses (BR-13).',
  })
  @Allow()
  reason?: unknown;
}

/** Request body for `POST /v1/operator/accounts/{id}/lock` (BL-472): a reason code and an optional note. */
export class OperatorAccountLockBodyDto extends OperatorAccountStatusBodyDto {
  @ApiProperty({
    type: String,
    required: false,
    minLength: 1,
    maxLength: MAX_REASON_LENGTH,
    example: 'Đường dây #7',
    description:
      'Optional operator note (1..200 chars after NFC+trim, no control characters). Kept only in the audit fingerprint with the reason, never in clear (BR-13).',
  })
  @Allow()
  note?: unknown;
}

/** Four fields and no balance or reason (FR-ACC-03, BR-13). */
export class OperatorAccountStatusResponseDto {
  @ApiProperty({ format: 'uuid', example: '2e859a80-d4d0-471d-8cee-e9d0de9d4bc7' })
  id!: string;

  @ApiProperty({ enum: ['CHECKING', 'SAVINGS'], example: 'CHECKING' })
  type!: 'CHECKING' | 'SAVINGS';

  @ApiProperty({ enum: ['ACTIVE', 'LOCKED'], example: 'LOCKED' })
  status!: 'ACTIVE' | 'LOCKED';

  @ApiProperty({
    type: String,
    format: 'date-time',
    example: '2026-11-08T05:10:00.123Z',
  })
  updatedAt!: string;
}

export function parseAccountUuid(rawId: string): string {
  if (typeof rawId !== 'string') invalid('id must be a valid UUID');
  const trimmed = rawId.trim();
  if (!UUID_PATTERN.test(trimmed)) invalid('id must be a valid UUID');
  return trimmed.toLowerCase();
}

function bodyObject(rawBody: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    invalid('request body must be a JSON object');
  }
  const body = rawBody as Record<string, unknown>;
  if (Object.keys(body).some(key => !allowed.includes(key))) {
    invalid('unknown property in request body');
  }
  return body;
}

/** One reason-like text field: a string of 1..200 code points after NFC+trim, no control characters. */
function normalizedText(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    invalid(`${field} is required and must be a string`);
  }
  if (LONE_SURROGATE_PATTERN.test(value)) {
    invalid(`${field} must not contain lone UTF-16 surrogates`);
  }
  const normalized = value.normalize('NFC').trim();
  const codePointLength = [...normalized].length;
  if (codePointLength < 1 || codePointLength > MAX_REASON_LENGTH) {
    invalid(`${field} must contain 1 to ${MAX_REASON_LENGTH} characters`);
  }
  if (/\p{Cc}/u.test(normalized)) {
    invalid(`${field} must not contain control characters`);
  }
  return normalized;
}

export function parseStatusReason(rawBody: unknown): string {
  return normalizedText(bodyObject(rawBody, ['reason']).reason, 'reason');
}

/**
 * BL-472: the lock body is a reason (a code from the list, or legacy free text, which resolves to
 * `OPERATOR_LOCK`) and an optional note. The note is never stored in clear: it joins the reason in the
 * audit fingerprint.
 */
export function parseLockBody(rawBody: unknown): { reason: string; note: string | null } {
  const body = bodyObject(rawBody, ['reason', 'note']);
  const reason = normalizedText(body.reason, 'reason');
  const note = body.note === undefined ? null : normalizedText(body.note, 'note');
  return { reason, note };
}

/** The text the audit fingerprint covers: the reason, then the note on its own line when there is one. */
export function lockReasonText(body: { reason: string; note: string | null }): string {
  return body.note === null ? body.reason : `${body.reason}\n${body.note}`;
}

/**
 * 32 hex chars of SHA-256 over the exact NFC+trimmed reason string (preserving case).
 * Prevents raw free-text PII from entering `audit_log.metadata` while letting an auditor
 * verify a reason string against the audit record (`audit-metadata.guard.ts`).
 */
export function fingerprintReason(normalizedReason: string): string {
  return createHash('sha256').update(normalizedReason, 'utf8').digest('hex').slice(0, 32);
}

export function resolveLockReason(normalizedReason: string): AuditReason {
  return KNOWN_LOCK_REASONS.get(normalizedReason) ?? AuditReason.OPERATOR_LOCK;
}

export function resolveUnlockReason(normalizedReason: string): AuditReason {
  return KNOWN_UNLOCK_REASONS.get(normalizedReason) ?? AuditReason.OPERATOR_UNLOCK;
}
