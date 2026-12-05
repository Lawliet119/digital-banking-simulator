import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { limitsConfig } from '@config/limits.config';
import { TransactionService } from '@database/transaction.service';
import { runsJob } from '@common/app-role/app-role';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { MetricsService } from '@common/metrics';
import { PollingLoop } from '@common/utils/polling-loop';

export const DEFERRED_CREDIT_AGE_METRIC = 'deferred_credit_oldest_pending_age_seconds';

/**
 * The accounts that have unsettled credits, the one waiting longest first, read from the partial
 * index `pending_credits_unsettled_idx`. Bounded: with more accounts than this the rest are taken
 * by the next run, in the same oldest-first order, so none starves.
 */
export const PENDING_ACCOUNTS_SQL = `
  SELECT account_id AS "accountId"
  FROM pending_credits
  WHERE settled_at IS NULL
  GROUP BY account_id
  ORDER BY min(created_at)
  LIMIT 100`;

/** Age, by the database clock, of the oldest unsettled credit; 0 when nothing waits. */
export const PENDING_AGE_SQL = `
  SELECT COALESCE(GREATEST(0, EXTRACT(EPOCH FROM clock_timestamp() - min(created_at))), 0)::float8 AS age
  FROM pending_credits
  WHERE settled_at IS NULL`;

/** A settlement waits behind a payment of the fund holding its row: never longer than this. */
const SETTLE_STATEMENT_TIMEOUT_MS = 10_000;
const READ_STATEMENT_TIMEOUT_MS = 2000;

export interface SettlementRun {
  accounts: number;
  settled: number;
  /** Accounts whose settlement failed this pass; the others were still settled. */
  failed: number;
  /** Some account had more waiting than one batch: run again at once. */
  full: boolean;
}

/**
 * ADR-17: credits the deferred-credit (donation) accounts. A transfer into such an account wrote
 * its DEBIT line and a `pending_credits` row; this job turns the rows into CREDIT lines in
 * batches, one transaction and one lock of the account row per batch, through the SECURITY
 * DEFINER function `settle_pending_credits` (migration 1795000018000), so the worker has no write
 * right on `ledger_entries` or `accounts`.
 *
 * Runs only in a worker process. Several workers may run it at once: the function takes a
 * per-account advisory try-lock, so a second caller for the same account returns at once.
 * Every unsettled row is settled whatever the account's flag or status is now: the money has
 * already left the sender, so a fund that was locked or switched back after the transfer still
 * receives it.
 */
@Injectable()
export class DeferredCreditSettlementService
  implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly logger = new Logger(DeferredCreditSettlementService.name);
  private readonly loop = new PollingLoop(
    async () => {
      const run = await this.settleOnce();
      return run.full ? 0 : this.config.deferredCredit.intervalMs;
    },
    error => this.logger.error(safeErrorMetadata(error), 'Deferred credit settlement failed'),
  );

  constructor(
    private readonly tx: TransactionService,
    private readonly metrics: MetricsService,
    @Inject(limitsConfig.KEY) private readonly config: ConfigType<typeof limitsConfig>,
  ) {}

  onModuleInit(): void {
    if (!runsJob('core')) return;
    // Pending credits that pile up (worker down or too slow) are the failure mode of ADR-17.
    this.metrics.registerGauge({
      name: DEFERRED_CREDIT_AGE_METRIC,
      unit: 'Seconds',
      read: () => this.oldestPendingAge(),
    });
  }

  onApplicationBootstrap(): void {
    if (!runsJob('core')) return;
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  /** One pass over the accounts that have something to settle. Exposed for tests. */
  async settleOnce(): Promise<SettlementRun> {
    const batch = this.config.deferredCredit.batchSize;
    const accounts = await this.tx.run(
      manager => manager.query<{ accountId: string }[]>(PENDING_ACCOUNTS_SQL),
      { statementTimeoutMs: READ_STATEMENT_TIMEOUT_MS, maxRetries: 0 },
    );
    let settled = 0;
    let failed = 0;
    let full = accounts.length === 100;
    for (const { accountId } of accounts) {
      // One account that fails (its row held by a payment past the lock timeout, or anything
      // persistent) must not stop the others: the list starts with the oldest account, so a throw
      // here would starve every donation account behind it on each pass.
      try {
        const count = await this.settleAccount(accountId, batch);
        settled += count;
        if (count >= batch) full = true;
      } catch (error) {
        failed += 1;
        this.logger.warn(
          { ...safeErrorMetadata(error), accountId },
          'Deferred credit settlement of one account failed; the others go on',
        );
      }
    }
    return { accounts: accounts.length, settled, failed, full };
  }

  /** Settles up to `limit` pending credits of one account; returns how many were settled. */
  async settleAccount(accountId: string, limit: number): Promise<number> {
    const [row] = await this.tx.run(
      manager =>
        manager.query<{ settled_count: number }[]>(
          'SELECT settled_count FROM settle_pending_credits($1::uuid, $2::integer)',
          [accountId, limit],
        ),
      { statementTimeoutMs: SETTLE_STATEMENT_TIMEOUT_MS },
    );
    // int4 and float8 come back from pg as JavaScript numbers; these are counts and seconds, not money.
    return row?.settled_count ?? 0;
  }

  async oldestPendingAge(): Promise<number> {
    return this.tx.run(
      async manager => {
        const rows = await manager.query<{ age: number }[]>(PENDING_AGE_SQL);
        return rows[0]?.age ?? 0;
      },
      { statementTimeoutMs: READ_STATEMENT_TIMEOUT_MS, maxRetries: 0 },
    );
  }
}
