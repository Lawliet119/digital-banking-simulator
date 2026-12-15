/**
 * The request was refused before it changed anything because a resource it needs is saturated
 * (bulkhead): for example too many transfers already wait on the same account in this task. It is
 * answered like a transient database error, 503 with `Retry-After` and
 * `SERVICE_TEMPORARILY_UNAVAILABLE` (ProblemDetailsFilter), so a client retries with the same
 * Idempotency-Key. Thrown inside a transaction, it rolls the transaction back.
 */
export type BusyReason =
  'bulkhead' | 'lock_timeout' | 'pool_exhausted' | 'query_timeout' | 'db_unavailable';

export class TemporarilyBusyError extends Error {
  readonly reason: BusyReason;

  constructor(message = 'Temporarily busy', reason: BusyReason = 'bulkhead') {
    super(message);
    this.name = 'TemporarilyBusyError';
    this.reason = reason;
  }
}
