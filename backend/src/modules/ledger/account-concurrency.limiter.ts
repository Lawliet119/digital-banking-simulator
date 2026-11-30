import { Inject, Injectable } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { limitsConfig } from '@config/limits.config';

/**
 * Bulkhead for account rows (load test 10, fan-in): every transfer holds a pooled connection while
 * it waits for its row locks, so hundreds of transfers into one hot row used to take the whole
 * connection pool and ordinary requests of other customers failed with them. This counts, per
 * task, the transfers in flight on each account row they will lock; a transfer that would push any
 * of its rows above `TRANSFER_ACCOUNT_CONCURRENCY` is refused at once (503, `TemporarilyBusyError`)
 * instead of waiting. A hot account then only slows the people paying into it.
 *
 * In memory and per task on purpose: no network call on the money path, and the point is to cap
 * what ONE task's pool can lose to one row. A donation account (ADR-17) is not locked by a
 * donation, so it is not counted for one either.
 */
@Injectable()
export class AccountConcurrencyLimiter {
  private readonly inFlight = new Map<string, number>();

  constructor(@Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>) {}

  /**
   * Takes one slot on every id, or none at all. Returns the release function, or `undefined` when
   * some id is full. Release is idempotent; call it once the transaction has ended.
   */
  tryAcquire(ids: readonly string[]): (() => void) | undefined {
    const max = this.limits.transfer.accountConcurrency;
    const unique = [...new Set(ids)];
    if (unique.some(id => (this.inFlight.get(id) ?? 0) >= max)) return undefined;
    for (const id of unique) this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of unique) {
        const left = (this.inFlight.get(id) ?? 1) - 1;
        if (left <= 0) this.inFlight.delete(id);
        else this.inFlight.set(id, left);
      }
    };
  }

  /** Transfers in flight on `id` in this task. For tests and diagnostics. */
  inFlightOn(id: string): number {
    return this.inFlight.get(id) ?? 0;
  }
}
