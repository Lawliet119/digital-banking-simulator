/**
 * Classification of database errors.
 *
 * Two different questions, two different sets:
 *  - isRetryableTransactionError: safe to re-run the WHOLE transaction right now (the database
 *    rolled it back on purpose because of a conflict). Timeouts are deliberately NOT here: a
 *    request that already waited too long would only deepen the queue by waiting again.
 *  - isTransientDbError: the failure is temporary and unrelated to the request's content, so the
 *    HTTP layer answers 503 + Retry-After instead of 500.
 *
 * Errors are inspected by walking `error`, `error.driverError` (TypeORM QueryFailedError) and
 * `error.cause`, because the SQLSTATE `code` lives at different depths depending on the caller.
 */

import type { BusyReason } from '../errors/temporarily-busy.error';

/** PostgreSQL SQLSTATE codes we branch on. */
export const PgErrorCode = {
  UNIQUE_VIOLATION: '23505',
  SERIALIZATION_FAILURE: '40001',
  DEADLOCK_DETECTED: '40P01',
  LOCK_NOT_AVAILABLE: '55P03',
  /** statement_timeout fired. */
  QUERY_CANCELED: '57014',
  /** idle_in_transaction_session_timeout fired: the server closed the session. */
  IDLE_IN_TRANSACTION_TIMEOUT: '25P03',
  ADMIN_SHUTDOWN: '57P01',
  CANNOT_CONNECT_NOW: '57P03',
  TOO_MANY_CONNECTIONS: '53300',
  CONNECTION_EXCEPTION: '08000',
  CONNECTION_DOES_NOT_EXIST: '08003',
  CONNECTION_FAILURE: '08006',
  SQLCLIENT_UNABLE_TO_ESTABLISH: '08001',
} as const;

const RETRYABLE_TRANSACTION_CODES: ReadonlySet<string> = new Set([
  PgErrorCode.DEADLOCK_DETECTED,
  PgErrorCode.SERIALIZATION_FAILURE,
]);

const TRANSIENT_PG_CODES: ReadonlySet<string> = new Set([
  ...RETRYABLE_TRANSACTION_CODES,
  PgErrorCode.LOCK_NOT_AVAILABLE,
  PgErrorCode.QUERY_CANCELED,
  PgErrorCode.IDLE_IN_TRANSACTION_TIMEOUT,
  PgErrorCode.ADMIN_SHUTDOWN,
  PgErrorCode.CANNOT_CONNECT_NOW,
  PgErrorCode.TOO_MANY_CONNECTIONS,
  PgErrorCode.CONNECTION_EXCEPTION,
  PgErrorCode.CONNECTION_DOES_NOT_EXIST,
  PgErrorCode.CONNECTION_FAILURE,
  PgErrorCode.SQLCLIENT_UNABLE_TO_ESTABLISH,
]);

/** Node socket-level errors that mean "the database was unreachable for a moment". */
const TRANSIENT_NODE_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
]);

/**
 * `pg` raises these two from its pool and client without any `code`: the pool ran out of free
 * connections for `connectionTimeoutMillis`, or a connection was cut under a running query. Both
 * are temporary, and they reach every authenticated route because the guard touches `users` (BL-129).
 * Matched on the exact message of an error that has no code, so a database error that happens to
 * quote this text cannot be mistaken for one.
 */
const TRANSIENT_POOL_MESSAGES: ReadonlySet<string> = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
]);

const MAX_CAUSE_DEPTH = 4;

const LOCK_WAIT_PG_CODES: ReadonlySet<string> = new Set([
  PgErrorCode.LOCK_NOT_AVAILABLE,
  PgErrorCode.DEADLOCK_DETECTED,
  PgErrorCode.SERIALIZATION_FAILURE,
]);

const QUERY_TIMEOUT_PG_CODES: ReadonlySet<string> = new Set([
  PgErrorCode.QUERY_CANCELED,
  PgErrorCode.IDLE_IN_TRANSACTION_TIMEOUT,
]);

const POOL_TIMEOUT_MESSAGES: ReadonlySet<string> = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);

function transientPoolMessage(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth++) {
    const record = current as {
      code?: unknown;
      message?: unknown;
      driverError?: unknown;
      cause?: unknown;
    };
    if (typeof record.code !== 'string' && typeof record.message === 'string') {
      if (TRANSIENT_POOL_MESSAGES.has(record.message)) return record.message;
    }
    current = record.driverError ?? record.cause;
  }
  return undefined;
}

/** First string `code` found on the error or anything it wraps. */
export function getErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; driverError?: unknown; cause?: unknown };
    if (typeof record.code === 'string') return record.code;
    current = record.driverError ?? record.cause;
  }
  return undefined;
}

/** A conflict the database rolled back; re-running the whole transaction is safe. */
export function isRetryableTransactionError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code !== undefined && RETRYABLE_TRANSACTION_CODES.has(code);
}

/**
 * Classifies a transient database error into a bounded 503 reason (BL-459 / A8) for structured logs
 * and the `X-Busy-Reason` header, without exposing raw SQL or driver messages.
 */
export function classifyTransientDbError(
  error: unknown,
): Exclude<BusyReason, 'bulkhead'> | undefined {
  const code = getErrorCode(error);
  if (code !== undefined) {
    if (LOCK_WAIT_PG_CODES.has(code)) return 'lock_timeout';
    if (code === PgErrorCode.TOO_MANY_CONNECTIONS) return 'pool_exhausted';
    if (QUERY_TIMEOUT_PG_CODES.has(code)) return 'query_timeout';
    if (TRANSIENT_PG_CODES.has(code) || TRANSIENT_NODE_CODES.has(code)) return 'db_unavailable';
    return undefined;
  }
  const msg = transientPoolMessage(error);
  if (!msg) return undefined;
  return POOL_TIMEOUT_MESSAGES.has(msg) ? 'pool_exhausted' : 'db_unavailable';
}

/** A temporary database failure unrelated to the request itself (answer 503, not 500). */
export function isTransientDbError(error: unknown): boolean {
  return classifyTransientDbError(error) !== undefined;
}

export function isUniqueViolation(error: unknown): boolean {
  return getErrorCode(error) === PgErrorCode.UNIQUE_VIOLATION;
}
