import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { TransactionService } from '@database/transaction.service';
import { Clock } from '@common/clock';
import { runsJob } from '@common/app-role/app-role';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { PollingLoop } from '@common/utils/polling-loop';
import {
  foldRows,
  incrementalParams,
  type Checkpoint,
  type FoldRow,
} from './reconciliation.checkpoint';
import { countReconciliationRun } from './reconciliation.metrics';
import {
  RECONCILIATION_CHECK_SQL,
  RECONCILIATION_FOLD_SQL,
  RECONCILIATION_INCREMENTAL_SQL,
  RECONCILIATION_MARK_SQL,
} from './reconciliation.sql';
import {
  classifyReconciliationSnapshot,
  failedReconciliationChecks,
  RECONCILIATION_ADVISORY_LOCK_KEY,
  type ClassifiedReconciliationRun,
  type MismatchedAccountDetail,
  type RawReconciliationSnapshot,
  type ReconciliationOutcome,
} from './reconciliation.types';

export { RECONCILIATION_CHECK_SQL };

const DEFAULT_RECONCILIATION_STATEMENT_TIMEOUT_MS = 60_000;
/** Lines younger than this stay out of the checkpoint (see RECONCILIATION_MARK_SQL). */
const DEFAULT_FOLD_MARGIN_SECONDS = 60;

const INSERT_RECONCILIATION_RUN_SQL = `
INSERT INTO public.reconciliation_runs (
  started_at,
  finished_at,
  status,
  total_debit,
  total_credit,
  total_balance,
  mismatched_accounts,
  details
) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
`;

export interface ReconcileOnceOptions {
  statementTimeoutMs?: number;
  /** Tests fold at once (0); the job leaves the last minute out of its checkpoint. */
  foldMarginSeconds?: number;
}

@Injectable()
export class ReconciliationService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(ReconciliationService.name);
  /** Kept only after a clean run; without it the next run reads the whole ledger. */
  private checkpoint?: Checkpoint;
  private readonly loop = new PollingLoop(
    async () => {
      await this.reconcileOnce();
      return this.config.reconciliationIntervalMs;
    },
    error => this.logger.error(safeErrorMetadata(error), 'Ledger reconciliation loop failed'),
  );

  constructor(
    private readonly tx: TransactionService,
    private readonly clock: Clock,
    @Inject(limitsConfig.KEY) private readonly config: ConfigType<typeof limitsConfig>,
  ) {}

  onApplicationBootstrap(): void {
    if (!runsJob('core')) return;
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  /**
   * Executes one ledger reconciliation run under a transaction-level advisory lock
   * (`pg_try_advisory_xact_lock(20261108, 117)`). If another worker instance already holds the
   * lock, returns `{ executed: false }` immediately without querying the ledger or inserting a row.
   */
  async reconcileOnce(options?: ReconcileOnceOptions): Promise<ReconciliationOutcome> {
    const outcome = await this.runOnce(options);
    // Counted after the row is committed, once per run; a run that found the lock taken wrote
    // nothing and counts nothing. Read-only: it changes neither the SQL nor the result.
    if (outcome.executed) {
      countReconciliationRun(outcome.status);
      // DBS-123: one structured line per run, whatever the status, so a run is visible in the log
      // without reading the table. Counts only: no account id, no balance (`reconciliation_runs`
      // keeps those for the operator).
      this.logger.log(
        {
          event: 'reconciliation_run',
          mode: outcome.mode,
          status: outcome.status,
          durationMs: outcome.finishedAt.getTime() - outcome.startedAt.getTime(),
          mismatchedAccounts: outcome.mismatchedAccounts,
        },
        'Ledger reconciliation run finished',
      );
    }
    return outcome;
  }

  private classify(rows: RawReconciliationSnapshot[]): {
    snapshot: RawReconciliationSnapshot;
    classified: ClassifiedReconciliationRun;
  } {
    const raw = rows[0];
    const snapshot: RawReconciliationSnapshot = {
      total_debit: String(raw.total_debit),
      total_credit: String(raw.total_credit),
      total_balance: String(raw.total_balance),
      debit_equals_credit: Boolean(raw.debit_equals_credit),
      total_balance_is_zero: Boolean(raw.total_balance_is_zero),
      completed_pairs_valid: Boolean(raw.completed_pairs_valid),
      daily_counters_valid: Boolean(raw.daily_counters_valid),
      mismatched_details: Array.isArray(raw.mismatched_details)
        ? raw.mismatched_details
        : (JSON.parse(String(raw.mismatched_details)) as MismatchedAccountDetail[]),
    };
    return { snapshot, classified: classifyReconciliationSnapshot(snapshot) };
  }

  /**
   * The check of one run: on the lines after the checkpoint when there is a fresh one, on the whole ledger otherwise.
   * A difference found on the new lines is never reported as it is: the whole ledger is read first.
   * Returns the checkpoint to keep, `undefined` when the next run has to read everything.
   */
  private async check(manager: EntityManager, nowMs: number, foldMarginSeconds: number) {
    const previous =
      this.checkpoint && nowMs - this.checkpoint.fullAtMs < this.config.reconciliationFullIntervalMs
        ? this.checkpoint
        : undefined;
    // Taken before the check: every line up to here was committed before the snapshot of the check.
    const mark = async (from: string): Promise<string> =>
      (
        await manager.query<{ mark: string }[]>(RECONCILIATION_MARK_SQL, [from, foldMarginSeconds])
      )[0].mark;

    let base = previous;
    let next = await mark(base?.mark ?? '0');
    let result = this.classify(
      await (base
        ? manager.query<RawReconciliationSnapshot[]>(
            RECONCILIATION_INCREMENTAL_SQL,
            incrementalParams(base),
          )
        : manager.query<RawReconciliationSnapshot[]>(RECONCILIATION_CHECK_SQL)),
    );
    if (base && result.classified.status !== 'OK') {
      base = undefined;
      next = await mark('0');
      result = this.classify(
        await manager.query<RawReconciliationSnapshot[]>(RECONCILIATION_CHECK_SQL),
      );
    }

    let checkpoint: Checkpoint | undefined;
    if (result.classified.status === 'OK') {
      const rows = await manager.query<FoldRow[]>(RECONCILIATION_FOLD_SQL, [
        base?.mark ?? '0',
        next,
      ]);
      checkpoint = {
        mark: next,
        fullAtMs: base?.fullAtMs ?? nowMs,
        accounts: foldRows(base?.accounts ?? new Map(), rows),
      };
    }
    const mode: 'full' | 'incremental' = base ? 'incremental' : 'full';
    return { ...result, mode, checkpoint };
  }

  private async runOnce(options?: ReconcileOnceOptions): Promise<ReconciliationOutcome> {
    const statementTimeoutMs =
      options?.statementTimeoutMs ?? DEFAULT_RECONCILIATION_STATEMENT_TIMEOUT_MS;
    let lockAcquired = false;
    let startedAt = this.clock.now();

    try {
      return await this.tx.run(
        async manager => {
          const lockRows = await manager.query<Array<{ acquired: boolean }>>(
            'SELECT pg_try_advisory_xact_lock($1, $2) AS acquired',
            [RECONCILIATION_ADVISORY_LOCK_KEY[0], RECONCILIATION_ADVISORY_LOCK_KEY[1]],
          );

          if (lockRows[0]?.acquired !== true) {
            return { executed: false };
          }

          lockAcquired = true;
          startedAt = this.clock.now();

          const { snapshot, classified, mode, checkpoint } = await this.check(
            manager,
            startedAt.getTime(),
            options?.foldMarginSeconds ?? DEFAULT_FOLD_MARGIN_SECONDS,
          );
          const finishedAt = this.clock.now();

          await this.insertRun(manager, startedAt, finishedAt, classified);

          if (classified.status === 'MISMATCH') {
            this.logger.warn(
              {
                status: classified.status,
                mismatchedAccounts: classified.mismatchedAccounts,
                failedChecks: failedReconciliationChecks(snapshot),
                totalDebit: classified.totalDebit,
                totalCredit: classified.totalCredit,
                totalBalance: classified.totalBalance,
              },
              'Ledger reconciliation detected mismatch',
            );
          } else if (classified.status === 'ERROR') {
            this.logger.error(
              {
                status: classified.status,
              },
              'Ledger reconciliation aggregate overflowed signed bigint range',
            );
          }

          this.checkpoint = checkpoint;
          return {
            executed: true,
            startedAt,
            finishedAt,
            mode,
            ...classified,
          };
        },
        { statementTimeoutMs, maxRetries: 0 },
      );
    } catch (error) {
      if (!lockAcquired) {
        throw error;
      }

      this.logger.error(
        safeErrorMetadata(error),
        'Ledger reconciliation query failed; recording ERROR run',
      );
      const finishedAt = this.clock.now();
      const errorRun: ClassifiedReconciliationRun = {
        status: 'ERROR',
        totalDebit: null,
        totalCredit: null,
        totalBalance: null,
        mismatchedAccounts: 0,
        details: null,
      };

      await this.tx.run(
        async manager => {
          await this.insertRun(manager, startedAt, finishedAt, errorRun);
        },
        { maxRetries: 0 },
      );

      return {
        executed: true,
        startedAt,
        finishedAt,
        mode: this.checkpoint ? 'incremental' : 'full',
        ...errorRun,
      };
    }
  }

  private async insertRun(
    manager: EntityManager,
    startedAt: Date,
    finishedAt: Date,
    classified: ClassifiedReconciliationRun,
  ): Promise<void> {
    await manager.query(INSERT_RECONCILIATION_RUN_SQL, [
      startedAt,
      finishedAt,
      classified.status,
      classified.totalDebit,
      classified.totalCredit,
      classified.totalBalance,
      classified.mismatchedAccounts,
      classified.details === null ? null : JSON.stringify(classified.details),
    ]);
  }
}
