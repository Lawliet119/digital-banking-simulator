import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { runsWorkers } from '@common/app-role/app-role';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { MetricsService } from '@common/metrics';
import { PollingLoop } from '@common/utils/polling-loop';
import type { MlFeatures } from '../ml/ml-features';
import type { GraphFeatures } from './graph-features';
import { GraphFeatureService } from './graph-feature.service';

/** 24-hour delayed scoring mark (plan §4.3 / neo4j plan §5.1): 86,400,000 ms. */
export const DELAYED_MARK_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DELAYED_BATCH_LIMIT = 50;
const IDLE_POLL_MS = 30_000;
const ERROR_DELAY_MS = 15_000;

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
}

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

const INSERT_DELAYED_SCORE_SQL = `
INSERT INTO public.delayed_risk_scores (
  transfer_id,
  as_of_ms,
  model_id,
  probability,
  threshold,
  would_flag,
  top_features
)
VALUES ($1::uuid, $2::bigint, $3, $4::float8, $5::float8, $6::boolean, $7::jsonb)
ON CONFLICT (transfer_id, as_of_ms, model_id) DO NOTHING
`.trim();

/**
 * Worker background job for the 24-hour delayed graph mark (plan §6.2, G5; ML plan §4.3).
 *
 * Finds customer-to-customer transfers (via `v_graph_edges`) that are at least 24 hours old and
 * have no `graph_features` row for `as_of_ms = at_ms + 24h`, computes the 5 graph features online
 * from Neo4j, persists them into `graph_features`, and (when a 20-feature shadow scorer is bound in
 * M7) records the 24h shadow decision into append-only `delayed_risk_scores` without touching
 * `risk_decisions` or `fraud_flags`.
 *
 * Isolation (AC #7): inactive unless both `runsWorkers()` and `NEO4J_URI` are enabled.
 */
@Injectable()
export class DelayedGraphScoringService
  implements OnApplicationBootstrap, BeforeApplicationShutdown
{
  private readonly logger = new Logger(DelayedGraphScoringService.name);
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
  ) {}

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
      String(DELAYED_MARK_MS),
      String(Math.floor(nowMs)),
      limit,
    ]);
    if (due.length === 0) {
      return { processed: 0, scored: 0, latencyMs: 0 };
    }

    const queries = due.map(row => ({
      transferId: row.transfer_id,
      asOfMs: Number(row.at_ms) + DELAYED_MARK_MS,
    }));

    const batch = await this.graphFeatures.computeOnlineBatch(queries);
    let scored = 0;

    if (this.delayedScorer) {
      for (let i = 0; i < due.length; i++) {
        const historical = due[i].ml_features;
        if (!historical) continue;
        const item = batch.items[i];
        try {
          const result = await this.delayedScorer.scoreDelayed({
            transferId: item.transferId,
            asOfMs: item.asOfMs,
            historical,
            graph: item.features,
          });
          if (!result) continue;
          await this.db.query(INSERT_DELAYED_SCORE_SQL, [
            item.transferId,
            String(item.asOfMs),
            result.modelId,
            result.probability,
            result.threshold,
            result.wouldFlag,
            JSON.stringify(result.topFeatures),
          ]);
          this.metrics?.recordDistribution('risk_ml_delayed_inference_ms', result.inferenceMs);
          scored += 1;
        } catch (error) {
          this.logger.warn(
            { transferId: item.transferId, errorName: (error as Error).name },
            'Delayed 24h ML shadow scoring skipped',
          );
        }
      }
    }

    return { processed: batch.items.length, scored, latencyMs: batch.latencyMs };
  }
}
