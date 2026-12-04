import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { type ConfigType } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import { runsWorkers } from '@common/app-role/app-role';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { MetricsService } from '@common/metrics';
import { neo4jConfig } from '@config/neo4j.config';
import { PollingLoop } from '@common/utils/polling-loop';
import { AuditService } from '@modules/audit';
import type { MlFeatures } from '../ml/ml-features';
import { countFlag } from '../risk-scoring.metrics';
import type { GraphFeatures } from './graph-features';
import { GraphFeatureService } from './graph-feature.service';

/** 24-hour delayed scoring mark (plan §4.3 / neo4j plan §5.1): 86,400,000 ms. */
export const DELAYED_MARK_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DELAYED_BATCH_LIMIT = 50;
const IDLE_POLL_MS = 30_000;
const ERROR_DELAY_MS = 15_000;
/** How often the job looks again at results that failed after their graph features were stored. */
export const DELAYED_RETRY_INTERVAL_MS = 5 * 60 * 1000;
/** Results older than this (by their 24-hour mark) are no longer retried. */
export const DELAYED_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_BACKOFF_BASE_MS = 5 * 60 * 1000;
const RETRY_BACKOFF_MAX_MS = 6 * 60 * 60 * 1000;
/** Bound of the in-memory backoff list; past it the oldest entries are dropped (they become eligible again). */
const RETRY_BACKOFF_MAX_ENTRIES = 500;

/** DI token for the optional 20-feature delayed ML shadow scorer (wired in ML M7). */
export const DELAYED_ML_SCORER = Symbol('DELAYED_ML_SCORER');

export interface DelayedTopFeature {
  readonly feature: string;
  readonly label: string;
  readonly contribution: number;
}

export interface DelayedMlScore {
  readonly modelId: string;
  readonly probability: number;
  readonly threshold: number;
  readonly wouldFlag: boolean;
  readonly topFeatures: readonly DelayedTopFeature[];
  readonly inferenceMs: number;
  /** The rule set says this model may open flags (`delayedMl.shadow: false`); absent or false = only record. */
  readonly live?: boolean;
}

/** What the 24-hour result led to; stored with it, because `delayed_risk_scores` is append-only. */
export type DelayedFlagOutcome = 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';

/** The audit line of a flag opened at t + 24h (`fraud.flagged` is the t = 0 rules flag). */
const DELAYED_FLAG_AUDIT_ACTION = 'fraud.flagged_delayed';

export interface DelayedMlScoringInput {
  readonly transferId: string;
  readonly asOfMs: number;
  readonly historical: MlFeatures;
  readonly graph: GraphFeatures;
}

export interface DelayedMlScorer {
  scoreDelayed(input: DelayedMlScoringInput): Promise<DelayedMlScore | null>;
}

export interface DelayedScoringRunResult {
  readonly processed: number;
  readonly scored: number;
  readonly latencyMs: number;
}

interface DueTransferRow {
  transfer_id: string;
  at_ms: string;
  ml_features: MlFeatures | null;
}

interface RetryRow {
  transfer_id: string;
  as_of_ms: string;
  in_graph: boolean;
  cycle_length: number;
  parallel_mule_count: number;
  dwell_time_min: number;
  forwarded_amount_match: number;
  receiver_onward_reach_7d: number;
  ml_features: MlFeatures;
}

const FIND_DUE_TRANSFERS_SQL = `
SELECT e.transfer_id,
       e.at_ms::text AS at_ms,
       d.feature_snapshot->'ml' AS ml_features
  FROM public.v_graph_edges e
  LEFT JOIN public.risk_decisions d ON d.transfer_id = e.transfer_id
 WHERE e.at_ms + $1::bigint <= $2::bigint
   AND NOT EXISTS (
     SELECT 1 FROM public.graph_features gf
      WHERE gf.transfer_id = e.transfer_id
        AND gf.as_of_ms = e.at_ms + $1::bigint
   )
 ORDER BY e.at_ms ASC, e.transfer_id ASC
 LIMIT $3
`.trim();

/**
 * Transfers whose 24-hour graph features are stored but whose result is not: the scorer or the
 * write of the result failed after `graph_features` was written, and `FIND_DUE_TRANSFERS_SQL` no
 * longer selects them. Only transfers that had a t = 0 ML snapshot can be scored at all. The scan of
 * `graph_features` is bounded by the retry window and runs once per DELAYED_RETRY_INTERVAL_MS.
 * $2 are transfers in backoff, left out in SQL so they cannot fill the LIMIT and starve the others.
 */
export const FIND_RETRY_TRANSFERS_SQL = `
SELECT gf.transfer_id,
       gf.as_of_ms::text AS as_of_ms,
       gf.in_graph, gf.cycle_length, gf.parallel_mule_count, gf.dwell_time_min,
       gf.forwarded_amount_match, gf.receiver_onward_reach_7d,
       d.feature_snapshot->'ml' AS ml_features
  FROM public.graph_features gf
  JOIN public.risk_decisions d ON d.transfer_id = gf.transfer_id
 WHERE gf.as_of_ms >= $1::bigint
   AND jsonb_typeof(d.feature_snapshot->'ml') = 'object'
   AND NOT EXISTS (
     SELECT 1 FROM public.delayed_risk_scores s
      WHERE s.transfer_id = gf.transfer_id AND s.as_of_ms = gf.as_of_ms
   )
   AND NOT (gf.transfer_id = ANY($2::uuid[]))
 ORDER BY gf.as_of_ms ASC, gf.transfer_id ASC
 LIMIT $3
`.trim();

const INSERT_DELAYED_SCORE_SQL = `
INSERT INTO public.delayed_risk_scores (
  transfer_id,
  as_of_ms,
  model_id,
  probability,
  threshold,
  would_flag,
  top_features,
  flag_outcome
)
VALUES ($1::uuid, $2::bigint, $3, $4::float8, $5::float8, $6::boolean, $7::jsonb, $8)
ON CONFLICT (transfer_id, as_of_ms, model_id) DO NOTHING
RETURNING transfer_id
`.trim();

/**
 * The flag of the model: same score as the decision (the invariant `fraud_flags_score_decision`),
 * MEDIUM, no rule hits. `ON CONFLICT DO NOTHING` is the "the transfer already has a flag" test, so
 * the model never replaces or duplicates the flag of the rules.
 */
export const INSERT_DELAYED_FLAG_SQL = `
INSERT INTO public.fraud_flags (
  transfer_id, score, risk_level, rule_set_version,
  source, ml_model_id, ml_probability, ml_threshold, ml_top_features
)
SELECT d.transfer_id, d.rule_score, 'MEDIUM', d.rule_set_version,
       'DELAYED_ML_V2', $2, $3::float8, $4::float8, $5::jsonb
  FROM public.risk_decisions d
 WHERE d.transfer_id = $1::uuid
ON CONFLICT (transfer_id) DO NOTHING
RETURNING transfer_id
`.trim();

/**
 * Worker background job for the 24-hour delayed graph mark (plan §6.2, G5; ML plan §4.3).
 *
 * Finds customer-to-customer transfers (via `v_graph_edges`) that are at least 24 hours old and
 * have no `graph_features` row for `as_of_ms = at_ms + 24h`, computes the 5 graph features online
 * from Neo4j, persists them into `graph_features`, and (when a 20-feature scorer is bound in M7)
 * records the 24h result into append-only `delayed_risk_scores`. Under a shadow rule set
 * (`delayedMl.shadow: true`, version 4) that is all it does. Under a live one (version 5) a result at
 * or above the threshold also opens a flag with source `DELAYED_ML_V2` when the transfer has none, or
 * is recorded as a confirmation when the rules already flagged it; `risk_decisions` is never touched.
 *
 * Isolation (AC #7): inactive unless both `runsWorkers()` and `NEO4J_URI` are enabled.
 */
@Injectable()
export class DelayedGraphScoringService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(DelayedGraphScoringService.name);
  /** Transfers whose last attempt failed: when they may be tried again, and how many attempts failed. */
  private readonly backoff = new Map<string, { nextMs: number; attempts: number }>();
  private lastRetryMs = Number.NEGATIVE_INFINITY;
  private readonly loop = new PollingLoop(
    async () => {
      const outcome = await this.scoreDueOnce();
      return outcome.processed >= DEFAULT_DELAYED_BATCH_LIMIT ? 0 : IDLE_POLL_MS;
    },
    error => this.logger.error(safeErrorMetadata(error), 'Delayed 24h graph scoring poll failed'),
    ERROR_DELAY_MS,
  );

  constructor(
    private readonly db: DataSource,
    private readonly graphFeatures: GraphFeatureService,
    @Optional() @Inject(DELAYED_ML_SCORER) private readonly delayedScorer?: DelayedMlScorer,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly audit?: AuditService,
    @Optional() @Inject(neo4jConfig.KEY) private readonly config?: ConfigType<typeof neo4jConfig>,
  ) {}

  private get markMs(): number {
    return this.config?.delayedMarkMs ?? DELAYED_MARK_MS;
  }

  get isPolling(): boolean {
    return this.loop.isRunning;
  }

  onApplicationBootstrap(): void {
    if (!runsWorkers() || !this.graphFeatures.isEnabled) return;
    this.loop.start();
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  /** Processes one batch of transfers whose 24-hour mark has arrived. */
  async scoreDueOnce(options?: {
    nowMs?: number;
    limit?: number;
  }): Promise<DelayedScoringRunResult> {
    if (!this.graphFeatures.isEnabled) {
      return { processed: 0, scored: 0, latencyMs: 0 };
    }
    const nowMs = options?.nowMs ?? Date.now();
    const limit = options?.limit ?? DEFAULT_DELAYED_BATCH_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new Error('limit must be an integer between 1 and 1000');
    }

    const due: DueTransferRow[] = await this.db.query(FIND_DUE_TRANSFERS_SQL, [
      String(this.markMs),
      String(Math.floor(nowMs)),
      limit,
    ]);

    let processed = 0;
    let scored = 0;
    let latencyMs = 0;
    if (due.length > 0) {
      const queries = due.map(row => ({
        transferId: row.transfer_id,
        asOfMs: Number(row.at_ms) + this.markMs,
      }));
      const batch = await this.graphFeatures.computeOnlineBatch(queries);
      processed = batch.items.length;
      latencyMs = batch.latencyMs;
      const scorer = this.delayedScorer;
      if (scorer) {
        for (let i = 0; i < due.length; i++) {
          const historical = due[i].ml_features;
          if (!historical) continue;
          const item = batch.items[i];
          const result = await this.scoreOne(
            scorer,
            {
              transferId: item.transferId,
              asOfMs: item.asOfMs,
              historical,
              graph: item.features,
            },
            nowMs,
          );
          if (result === 'scored') scored += 1;
        }
      }
    }

    // The graph features above are stored before the result, so a result that failed is not due any
    // more: look for those separately, not on every poll.
    if (this.delayedScorer && nowMs - this.lastRetryMs >= DELAYED_RETRY_INTERVAL_MS) {
      this.lastRetryMs = nowMs;
      scored += await this.retryFailed(this.delayedScorer, nowMs, limit);
    }

    return { processed, scored, latencyMs };
  }

  /**
   * Scores again, from the STORED graph features (the evidence must be what the score used), the
   * transfers whose result is missing. A scorer that answers null means the rule set has no delayed
   * model: nothing can be scored this pass, so it stops there.
   */
  private async retryFailed(
    scorer: DelayedMlScorer,
    nowMs: number,
    limit: number,
  ): Promise<number> {
    const waiting = [...this.backoff].filter(([, b]) => b.nextMs > nowMs).map(([id]) => id);
    const rows: RetryRow[] = await this.db.query(FIND_RETRY_TRANSFERS_SQL, [
      String(Math.floor(nowMs - DELAYED_RETRY_WINDOW_MS)),
      waiting,
      limit,
    ]);
    let scored = 0;
    for (const row of rows) {
      const graph: GraphFeatures = {
        inGraph: row.in_graph,
        cycleLength: row.cycle_length,
        parallelMuleCount: row.parallel_mule_count,
        dwellTimeMin: row.dwell_time_min,
        forwardedAmountMatch: row.forwarded_amount_match === 1 ? 1 : 0,
        receiverOnwardReach7d: row.receiver_onward_reach_7d,
      };
      const result = await this.scoreOne(
        scorer,
        {
          transferId: row.transfer_id,
          asOfMs: Number(row.as_of_ms),
          historical: row.ml_features,
          graph,
        },
        nowMs,
      );
      if (result === 'off') break;
      if (result === 'scored') scored += 1;
    }
    return scored;
  }

  /** One transfer: score, store, count. A failure is logged and put in backoff, never thrown. */
  private async scoreOne(
    scorer: DelayedMlScorer,
    input: DelayedMlScoringInput,
    nowMs: number,
  ): Promise<'scored' | 'off' | 'failed'> {
    const { transferId, asOfMs } = input;
    try {
      const result = await scorer.scoreDelayed(input);
      if (!result) return 'off';
      const outcome = await this.record(transferId, asOfMs, result);
      this.backoff.delete(transferId);
      this.metrics?.recordDistribution('risk_ml_delayed_inference_ms', result.inferenceMs);
      if (outcome === 'OPENED') countFlag('MEDIUM');
      return 'scored';
    } catch (error) {
      const attempts = (this.backoff.get(transferId)?.attempts ?? 0) + 1;
      this.backoff.delete(transferId);
      this.backoff.set(transferId, {
        attempts,
        nextMs: nowMs + Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (attempts - 1), RETRY_BACKOFF_MAX_MS),
      });
      for (const id of this.backoff.keys()) {
        if (this.backoff.size <= RETRY_BACKOFF_MAX_ENTRIES) break;
        this.backoff.delete(id);
      }
      this.logger.warn(
        { transferId, attempts, errorName: (error as Error).name },
        'Delayed 24h ML scoring failed; it is retried later',
      );
      return 'failed';
    }
  }

  /**
   * Stores one 24-hour result. Shadow (version 4) and a result below the threshold are one INSERT.
   * A live result at or above the threshold runs in one transaction: the flag (if the transfer has
   * none), the result with its outcome, and the audit line commit together or not at all, so a
   * flag never exists without the evidence of why, and a result never claims a flag that is not there.
   */
  private async record(
    transferId: string,
    asOfMs: number,
    result: DelayedMlScore,
  ): Promise<DelayedFlagOutcome> {
    const store = (runner: Pick<EntityManager, 'query'>, outcome: DelayedFlagOutcome) =>
      runner.query<unknown[]>(INSERT_DELAYED_SCORE_SQL, [
        transferId,
        String(asOfMs),
        result.modelId,
        result.probability,
        result.threshold,
        result.wouldFlag,
        JSON.stringify(result.topFeatures),
        outcome,
      ]);

    if (!result.live) {
      await store(this.db, 'SHADOW');
      return 'SHADOW';
    }
    if (!result.wouldFlag) {
      await store(this.db, 'NONE');
      return 'NONE';
    }
    const audit = this.audit;
    if (!audit) throw new Error('A live delayed model needs the audit service');
    return this.db.transaction(async manager => {
      const opened = await manager.query<unknown[]>(INSERT_DELAYED_FLAG_SQL, [
        transferId,
        result.modelId,
        result.probability,
        result.threshold,
        JSON.stringify(result.topFeatures),
      ]);
      const outcome: DelayedFlagOutcome = opened.length > 0 ? 'OPENED' : 'CONFIRMED';
      if ((await store(manager, outcome)).length === 0) {
        // Already scored: roll the flag back with it, so a retry cannot leave a half result.
        throw new Error('Delayed score already recorded');
      }
      if (outcome === 'OPENED') {
        await audit.record(manager, {
          actor: null,
          role: 'worker',
          action: DELAYED_FLAG_AUDIT_ACTION,
          outcome: 'SUCCESS',
          target: { type: 'transfer', id: transferId },
          correlationId: randomUUID(),
          metadata: { count: result.topFeatures.length },
        });
      }
      return outcome;
    });
  }
}
