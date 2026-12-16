import { createHash } from 'node:crypto';
import { BadRequestException } from '@nestjs/common';
import { ApiProperty } from '@nestjs/swagger';
import { Allow } from 'class-validator';

export const MAX_REASON_LENGTH = 200;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONE_SURROGATE_PATTERN = /[\uD800-\uDFFF]/;

function invalid(message: string): never {
  throw new BadRequestException({ errors: [message] });
}

/**
 * Request body with the operator's mandatory reason (deferred credit, ADR-17).
 * `@Allow()` lets the global `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true })`
 * keep `reason` while rejecting unknown properties; `parseStatusReason` enforces the full contract.
 */
export class OperatorAccountStatusBodyDto {
  @ApiProperty({
    type: String,
    minLength: 1,
    maxLength: MAX_REASON_LENGTH,
    example: 'Quỹ ủng hộ đồng bào',
    description:
      'Operator note (1..200 chars after NFC+trim, no control characters). Kept only as a fingerprint in the audit line, never in clear.',
  })
  @Allow()
  reason?: unknown;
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
 * 32 hex chars of SHA-256 over the exact NFC+trimmed reason string (preserving case).
 * Prevents raw free-text PII from entering `audit_log.metadata` while letting an auditor
 * verify a reason string against the audit record (`audit-metadata.guard.ts`).
 */
export function fingerprintReason(normalizedReason: string): string {
  return createHash('sha256').update(normalizedReason, 'utf8').digest('hex').slice(0, 32);
}
