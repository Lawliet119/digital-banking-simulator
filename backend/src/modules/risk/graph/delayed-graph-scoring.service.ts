import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
  type OnModuleInit,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { type ConfigType } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import { runsJob } from '@common/app-role/app-role';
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
/** The 168-hour (7-day) mark of the three-mark model (ML M9): 604,800,000 ms. */
export const DELAYED_MARK_168_MS = 7 * DELAYED_MARK_MS;
/** The marks after t = 0; the feature `as_of_hours` is always this nominal value, also on a compressed clock. */
export type DelayedMarkHours = 24 | 168;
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
/** How long the gauge query may run; past it the flush skips the gauge for this minute. */
const DUE_AGE_STATEMENT_TIMEOUT_MS = 2_000;

/**
 * How far the lower bound of the due query stays behind "now - mark": a decision is committed well within this after
 * its `decided_at`, and the clocks of the worker and the database differ by less.
 */
export const DELAYED_BOUND_SLACK_MS = 60_000;
/** The lower bound is dropped this often, so the whole history is read again (cheap insurance). */
export const DELAYED_BOUND_RESET_MS = 60 * 60 * 1000;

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
  /** Which mark this result belongs to; absent = 24. */
  readonly markHours?: DelayedMarkHours;
  /** `fraud_flags.source` of a flag this result opens; absent = `DELAYED_ML_V2`. */
  readonly flagSource?: 'DELAYED_ML_V2' | 'DELAYED_ML_V3' | 'MODEL';
  /** ML M10 (one score): the 0-100 score of this mark. Absent under versions 4 to 6. */
  readonly score?: number;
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
  /** The mark being scored; absent = 24. */
  readonly markHours?: DelayedMarkHours;
  /** ML M10: the seven raw rule columns of t = 0 (`feature_snapshot.rule`); null under versions 4 to 6. */
  readonly rule?: unknown;
}

export interface DelayedMlScorer {
  scoreDelayed(input: DelayedMlScoringInput): Promise<DelayedMlScore | null>;
  /** The marks the current rule set scores; absent = only the 24-hour one. */
  activeMarks?(): Promise<readonly DelayedMarkHours[]>;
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
  rule_features: unknown;
}

interface RetryRow {
  transfer_id: string;
  as_of_ms: string;
  /** `as_of_ms` minus the time of the transfer: which mark the stored graph features belong to. */
  offset_ms: string;
  in_graph: boolean;
  cycle_length: number;
  parallel_mule_count: number;
  dwell_time_min: number;
  forwarded_amount_match: number;
  receiver_onward_reach_7d: number;
  ml_features: MlFeatures;
  rule_features: unknown;
}

export const FIND_DUE_TRANSFERS_SQL = `
SELECT e.transfer_id,
       e.at_ms::text AS at_ms,
       d.feature_snapshot->'ml' AS ml_features,
       d.feature_snapshot->'rule' AS rule_features
  FROM public.risk_decisions d
 CROSS JOIN LATERAL (
   SELECT g.transfer_id, g.at_ms FROM public.v_graph_edges g WHERE g.transfer_id = d.transfer_id OFFSET 0
 ) e
 WHERE d.decided_at >= to_timestamp($6::float8 / 1000)
   AND e.at_ms + $1::bigint <= $2::bigint
   AND (NOT $4::boolean OR EXISTS (
     SELECT 1 FROM public.risk_rule_sets s
      WHERE s.version = d.rule_set_version AND s.config ? 'model'
   ))
   AND NOT EXISTS (
     SELECT 1 FROM public.graph_features gf
      WHERE gf.transfer_id = e.transfer_id
        AND gf.as_of_ms = e.at_ms + $1::bigint
   )
   AND NOT EXISTS (
     SELECT 1 FROM public.fraud_flags rf
      WHERE rf.transfer_id = e.transfer_id AND rf.review_status <> 'OPEN'
   )
   AND (e.transfer_id::text || '|' || (e.at_ms + $1::bigint)::text) <> ALL($5::text[])
   AND d.feature_snapshot ? 'rule'
 ORDER BY e.at_ms ASC, e.transfer_id ASC
 LIMIT $3
`.trim();

/**
 * The due query starts from the decisions, not from the transfers: a donation into a deferred-credit account has none
 * (ADR-17), so it costs nothing here. $6 (ms) is the lower bound on `decided_at`: everything decided before it was
 * already worked through. It is safe because a decision is never older than its transfer, so a transfer still to do
 * with `at_ms >= bound` has `decided_at >= bound`, also when it was scored late.
 *
 * Gauge (BL-458): seconds since the OLDEST transfer still waiting for a mark became due. 0 when none waits.
 * Read once per metrics flush, per mark of the rule set; backoff is NOT left out here, so a transfer stuck in
 * retries keeps the gauge up. Under the load test of 2026-12-04 the loop stopped scoring for good and nothing
 * showed it.
 */
export const DELAYED_DUE_AGE_METRIC = 'graph_delayed_oldest_due_age_seconds';

/**
 * Due transfers of ONE mark, $1 its length in ms. $5 are the `transfer|as_of_ms` keys in backoff (a Neo4j read
 * timeout, BL-458), left out so a transfer too expensive for the graph cannot hold the head of the queue. $4 = true when the active rule set has the three-mark model:
 * only a transfer DECIDED under a rule set with that model block is scored then, so turning the model on
 * never scores the history of versions 4 and 5 (every old transfer would be "due" at the 168-hour mark). A transfer closes (it is no longer selected, and nothing of
 * it is deleted) when its flag was reviewed; after the 168-hour mark has its graph features it has none left
 * to do. The score history and the flags stay.
 *
 * Transfers whose graph features of a mark are stored but whose result is not: the scorer or the
 * write of the result failed after `graph_features` was written, and `FIND_DUE_TRANSFERS_SQL` no
 * longer selects them. Only transfers that had a t = 0 ML snapshot can be scored at all. The scan of
 * `graph_features` is bounded by the retry window and runs once per DELAYED_RETRY_INTERVAL_MS.
 * $4 is the length of the 24-hour mark: a stored row for a longer mark (168 h) belongs to a decision made
 * under a rule set with a `model` block, never to a version 4 or 5 transfer.
 * $2 are the `transfer|as_of_ms` keys in backoff, left out in SQL so they cannot fill the LIMIT and starve the others.
 */
export const FIND_RETRY_TRANSFERS_SQL = `
SELECT gf.transfer_id,
       gf.as_of_ms::text AS as_of_ms,
       gf.in_graph, gf.cycle_length, gf.parallel_mule_count, gf.dwell_time_min,
       gf.forwarded_amount_match, gf.receiver_onward_reach_7d,
       (gf.as_of_ms - e.at_ms)::text AS offset_ms,
       d.feature_snapshot->'ml' AS ml_features,
       d.feature_snapshot->'rule' AS rule_features
  FROM public.graph_features gf
  JOIN public.risk_decisions d ON d.transfer_id = gf.transfer_id
  JOIN public.v_graph_edges e ON e.transfer_id = gf.transfer_id
  LEFT JOIN public.risk_rule_sets rs ON rs.version = d.rule_set_version
 WHERE gf.as_of_ms >= $1::bigint
   AND ((gf.as_of_ms - e.at_ms) <= $4::bigint OR rs.config ? 'model')
   AND jsonb_typeof(d.feature_snapshot->'ml') = 'object'
   AND d.feature_snapshot ? 'rule'
   AND NOT EXISTS (
     SELECT 1 FROM public.delayed_risk_scores s
      WHERE s.transfer_id = gf.transfer_id AND s.as_of_ms = gf.as_of_ms
   )
   AND NOT EXISTS (
     SELECT 1 FROM public.fraud_flags rf
      WHERE rf.transfer_id = gf.transfer_id AND rf.review_status <> 'OPEN'
   )
   AND NOT ((gf.transfer_id::text || '|' || gf.as_of_ms::text) = ANY($2::text[]))
 ORDER BY gf.as_of_ms ASC, gf.transfer_id ASC
 LIMIT $3
`.trim();

export const INSERT_DELAYED_SCORE_SQL = `
INSERT INTO public.delayed_risk_scores (
  transfer_id,
  as_of_ms,
  model_id,
  probability,
  threshold,
  would_flag,
  top_features,
  flag_outcome,
  mark_hours,
  score
)
VALUES ($1::uuid, $2::bigint, $3, $4::float8, $5::float8, $6::boolean, $7::jsonb, $8, $9::smallint, $10::smallint)
ON CONFLICT (transfer_id, as_of_ms, model_id) DO NOTHING
RETURNING transfer_id
`.trim();

/**
 * The flag of the model: same score as the decision (the invariant `fraud_flags_score_decision`),
 * MEDIUM, no rule hits; $6 is the source (`DELAYED_ML_V2` when null). `ON CONFLICT DO NOTHING` is the "the transfer already has a flag" test, so
 * the model never replaces or duplicates the flag of the rules.
 */
export const INSERT_DELAYED_FLAG_SQL = `
INSERT INTO public.fraud_flags (
  transfer_id, score, risk_level, rule_set_version,
  source, ml_model_id, ml_probability, ml_threshold, ml_top_features
)
SELECT d.transfer_id, d.rule_score, 'MEDIUM', d.rule_set_version,
       COALESCE($6::text, 'DELAYED_ML_V2'), $2, $3::float8, $4::float8, $5::jsonb
  FROM public.risk_decisions d
 WHERE d.transfer_id = $1::uuid
ON CONFLICT (transfer_id) DO NOTHING
RETURNING transfer_id
`.trim();

/**
 * The flag of the one score at a LATER mark (ML M10): the score and the level are those of THIS mark (50 or more), not
 * the decision's, which was made at t = 0 and never changes. $2 model, $3 probability, $4 threshold, $5 top features,
 * $6 the score of the mark, $7 the mark in hours. The level is the cut of the rule set (50 and 80), written here and
 * judged again at COMMIT by `fraud_flags_level_threshold`. A transfer that already has a flag keeps it (`DO NOTHING`).
 */
export const INSERT_MODEL_FLAG_SQL = `
INSERT INTO public.fraud_flags (
  transfer_id, score, risk_level, rule_set_version,
  source, ml_model_id, ml_probability, ml_threshold, ml_top_features, ml_mark_hours
)
SELECT d.transfer_id, $6::int, CASE WHEN $6::int >= 80 THEN 'HIGH' ELSE 'MEDIUM' END, d.rule_set_version,
       'MODEL', $2, $3::float8, $4::float8, $5::jsonb, $7::smallint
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
 * Isolation (AC #7): inactive unless both `runsJob('graph')` and `NEO4J_URI` are enabled.
 */
@Injectable()
export class DelayedGraphScoringService
  implements OnModuleInit, OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(DelayedGraphScoringService.name);
  /** Transfers whose last attempt failed: when they may be tried again, and how many attempts failed. */
  private readonly backoff = new Map<string, { nextMs: number; attempts: number }>();
  private lastRetryMs = Number.NEGATIVE_INFINITY;
  /** Per mark: the lower bound of the due query (see FIND_DUE_TRANSFERS_SQL). */
  private readonly bounds = new Map<DelayedMarkHours, number>();
  /** Per mark: `transfer|as_of_ms` -> time of the transfer, for those the graph could not read yet. */
  private readonly unread = new Map<DelayedMarkHours, Map<string, number>>();
  private boundsFor = '';
  private boundsSinceMs = 0;
  private readonly loop = new PollingLoop(
    async () => {
      const outcome = await this.scoreDueOnce();
      return outcome.processed >= DEFAULT_DELAYED_BATCH_LIMIT ? 0 : IDLE_POLL_MS;
    },
    error => this.logger.error(safeErrorMetadata(error), 'Delayed graph scoring poll failed'),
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

  /** Length of the 24-hour mark; a demo shortens it (`GRAPH_DELAYED_MARK_MS`). */
  private get markMs(): number {
    return this.config?.delayedMarkMs ?? DELAYED_MARK_MS;
  }

  /** Length of a mark in ms: the compressed one when the demo sets it, else the real hours. */
  private markLengthMs(hours: DelayedMarkHours): number {
    return hours === 24 ? this.markMs : (this.config?.delayedMark168Ms ?? DELAYED_MARK_168_MS);
  }

  /** The marks of the current rule set; a scorer that does not say scores the 24-hour one (versions 4 and 5). */
  private async marks(scorer: DelayedMlScorer | undefined): Promise<readonly DelayedMarkHours[]> {
    if (!scorer) return [24];
    return scorer.activeMarks ? await scorer.activeMarks() : [24];
  }

  get isPolling(): boolean {
    return this.loop.isRunning;
  }

  onModuleInit(): void {
    if (!runsJob('graph') || !this.graphFeatures.isEnabled) return;
    this.metrics?.registerGauge({
      name: DELAYED_DUE_AGE_METRIC,
      unit: 'Seconds',
      read: () => this.oldestDueAgeSeconds(),
    });
  }

  onApplicationBootstrap(): void {
    if (!runsJob('graph') || !this.graphFeatures.isEnabled) return;
    this.loop.start();
  }

  /** The gauge value: age of the oldest due transfer over the marks of the rule set, 0 when none is due. */
  async oldestDueAgeSeconds(nowMs = Date.now()): Promise<number> {
    const marks = await this.marks(this.delayedScorer);
    let oldest = 0;
    for (const hours of marks.length > 0 ? marks : ([24] as const)) {
      const markMs = this.markLengthMs(hours);
      const rows: DueTransferRow[] = await this.db.transaction(async manager => {
        await manager.query(`SET LOCAL statement_timeout = ${DUE_AGE_STATEMENT_TIMEOUT_MS}`);
        return manager.query(FIND_DUE_TRANSFERS_SQL, [
          String(markMs),
          String(Math.floor(nowMs)),
          1,
          marks.includes(168),
          [],
          String(this.bounds.get(hours) ?? 0),
        ]);
      });
      if (rows.length > 0) {
        oldest = Math.max(oldest, (nowMs - (Number(rows[0].at_ms) + markMs)) / 1000);
      }
    }
    return Math.max(0, Math.round(oldest));
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  /**
   * Processes one batch per mark of the rule set: the 24-hour mark and, under a rule set with the
   * three-mark model (version 6), the 168-hour one. Each mark has its own graph features (at
   * `t + mark`), its own result row and its own retry; a transfer whose flag was reviewed is not selected
   * again, and after its 168-hour result nothing is left to do for it.
   */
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

    const marks = await this.marks(this.delayedScorer);
    // Another set of marks means another rule set, which may make old decisions due again.
    if (marks.join() !== this.boundsFor || nowMs - this.boundsSinceMs >= DELAYED_BOUND_RESET_MS) {
      this.bounds.clear();
      this.boundsFor = marks.join();
      this.boundsSinceMs = nowMs;
    }
    const waiting = [...this.backoff].filter(([, b]) => b.nextMs > nowMs).map(([key]) => key);
    let processed = 0;
    let scored = 0;
    let latencyMs = 0;
    for (const hours of marks.length > 0 ? marks : ([24] as const)) {
      const markMs = this.markLengthMs(hours);
      const due: DueTransferRow[] = await this.db.query(FIND_DUE_TRANSFERS_SQL, [
        String(markMs),
        String(Math.floor(nowMs)),
        limit,
        marks.includes(168),
        waiting,
        String(this.bounds.get(hours) ?? 0),
      ]);
      if (due.length === 0) {
        this.advanceBound(hours, nowMs, markMs);
        continue;
      }
      const queries = due.map(row => ({
        transferId: row.transfer_id,
        asOfMs: Number(row.at_ms) + markMs,
      }));
      const batch = await this.graphFeatures.computeOnlineBatch(queries);
      processed += batch.items.length;
      latencyMs += batch.latencyMs;
      for (const failed of batch.failed ?? []) {
        // Neo4j stopped the query on its read timeout: back the transfer off like a failed score, so the next
        // polls take the transfers after it (FIND_DUE_TRANSFERS_SQL leaves the keys in backoff out).
        this.deferKey(`${failed.transferId}|${failed.asOfMs}`, nowMs);
        this.unreadOf(hours).set(`${failed.transferId}|${failed.asOfMs}`, failed.asOfMs - markMs);
      }
      for (const item of batch.items)
        this.unreadOf(hours).delete(`${item.transferId}|${item.asOfMs}`);
      // A full batch leaves later transfers for the next poll; the rows come ordered by time.
      if (batch.items.length + (batch.failed?.length ?? 0) === due.length) {
        const full = due.length >= limit ? Number(due[due.length - 1].at_ms) : undefined;
        this.advanceBound(hours, nowMs, markMs, full);
      }
      const historicalOf = new Map(due.map(row => [row.transfer_id, row.ml_features]));
      const ruleOf = new Map(due.map(row => [row.transfer_id, row.rule_features]));
      const scorer = this.delayedScorer;
      if (!scorer) continue;
      for (const item of batch.items) {
        const historical = historicalOf.get(item.transferId);
        if (!historical) continue;
        const result = await this.scoreOne(
          scorer,
          {
            transferId: item.transferId,
            asOfMs: item.asOfMs,
            historical,
            graph: item.features,
            markHours: hours,
            rule: ruleOf.get(item.transferId),
          },
          nowMs,
        );
        if (result === 'scored') scored += 1;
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
   * marks whose result is missing. A scorer that answers null means the rule set has no model for that
   * mark: nothing can be scored this pass, so it stops there.
   */
  private async retryFailed(
    scorer: DelayedMlScorer,
    nowMs: number,
    limit: number,
  ): Promise<number> {
    const active = await this.marks(scorer);
    const waiting = [...this.backoff].filter(([, b]) => b.nextMs > nowMs).map(([key]) => key);
    const rows: RetryRow[] = await this.db.query(FIND_RETRY_TRANSFERS_SQL, [
      String(Math.floor(nowMs - DELAYED_RETRY_WINDOW_MS)),
      waiting,
      limit,
      String(this.markLengthMs(24)),
    ]);
    let scored = 0;
    for (const row of rows) {
      // By length, not by equality: the env of the demo may change between two deploys.
      const hours: DelayedMarkHours = Number(row.offset_ms) > this.markLengthMs(24) ? 168 : 24;
      if (!active.includes(hours)) continue;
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
          markHours: hours,
          rule: row.rule_features,
        },
        nowMs,
      );
      if (result === 'off') break;
      if (result === 'scored') scored += 1;
    }
    return scored;
  }

  /** One transfer at one mark: score, store, count. A failure is logged and put in backoff, never thrown. */
  private async scoreOne(
    scorer: DelayedMlScorer,
    input: DelayedMlScoringInput,
    nowMs: number,
  ): Promise<'scored' | 'off' | 'failed'> {
    const { transferId, asOfMs } = input;
    const key = `${transferId}|${asOfMs}`;
    try {
      const result = await scorer.scoreDelayed(input);
      if (!result) return 'off';
      const outcome = await this.record(transferId, asOfMs, result);
      this.backoff.delete(key);
      this.metrics?.recordDistribution('risk_ml_delayed_inference_ms', result.inferenceMs);
      if (outcome === 'OPENED') countFlag('MEDIUM');
      return 'scored';
    } catch (error) {
      const attempts = this.deferKey(key, nowMs);
      this.logger.warn(
        {
          transferId,
          markHours: input.markHours ?? 24,
          attempts,
          errorName: (error as Error).name,
        },
        'Delayed ML scoring failed; it is retried later',
      );
      return 'failed';
    }
  }

  private unreadOf(hours: DelayedMarkHours): Map<string, number> {
    let unread = this.unread.get(hours);
    if (!unread) this.unread.set(hours, (unread = new Map<string, number>()));
    return unread;
  }

  /**
   * Moves the lower bound of a mark forward: to "now - mark - slack", but not past the last transfer of a full batch
   * nor past a transfer the graph still has to read. It never moves back, except for those.
   */
  private advanceBound(
    hours: DelayedMarkHours,
    nowMs: number,
    markMs: number,
    lastMs?: number,
  ): void {
    const caughtUp = Math.min(nowMs, Date.now()) - markMs - DELAYED_BOUND_SLACK_MS;
    const next = Math.max(this.bounds.get(hours) ?? 0, Math.min(caughtUp, lastMs ?? caughtUp));
    this.bounds.set(hours, Math.max(0, Math.min(next, ...this.unreadOf(hours).values())));
  }

  /** Puts `transfer|as_of_ms` in exponential backoff; returns how many attempts have now failed. */
  private deferKey(key: string, nowMs: number): number {
    const attempts = (this.backoff.get(key)?.attempts ?? 0) + 1;
    this.backoff.delete(key);
    this.backoff.set(key, {
      attempts,
      nextMs: nowMs + Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (attempts - 1), RETRY_BACKOFF_MAX_MS),
    });
    for (const id of this.backoff.keys()) {
      if (this.backoff.size <= RETRY_BACKOFF_MAX_ENTRIES) break;
      this.backoff.delete(id);
    }
    return attempts;
  }

  /**
   * Stores one result of a mark (24 h unless the result says 168 h). Shadow (version 4) and a result below the threshold are one INSERT.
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
        result.markHours ?? 24,
        result.score ?? null,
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
      const opened =
        result.flagSource === 'MODEL'
          ? await manager.query<unknown[]>(INSERT_MODEL_FLAG_SQL, [
              transferId,
              result.modelId,
              result.probability,
              result.threshold,
              JSON.stringify(result.topFeatures),
              result.score,
              result.markHours ?? 24,
            ])
          : await manager.query<unknown[]>(INSERT_DELAYED_FLAG_SQL, [
              transferId,
              result.modelId,
              result.probability,
              result.threshold,
              JSON.stringify(result.topFeatures),
              result.flagSource ?? 'DELAYED_ML_V2',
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
