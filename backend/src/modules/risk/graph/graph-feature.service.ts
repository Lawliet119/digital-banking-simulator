import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type BeforeApplicationShutdown,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { performance } from 'node:perf_hooks';
import { DataSource } from 'typeorm';
import { MetricsService } from '@common/metrics';
import { neo4jConfig } from '@config/neo4j.config';
import type { GraphQuery } from './graph-batch';
import type { GraphFeatures } from './graph-features';
import type { GraphClientConnector } from './graph-sync.consumer';
import { Neo4jGraphClient, isNeo4jTimeout, type GraphQueryRunner } from './neo4j/neo4j-client';
import { computeGraphFeaturesBatch, computeGraphFeaturesOne } from './neo4j/neo4j-features';
import { refillGraph } from './neo4j/neo4j-loader';
import { ensureGraphSchema } from './neo4j/neo4j-schema';

/** CloudWatch EMF distribution metric for online single-transfer graph feature latency (AC #6). */
export const GRAPH_FEATURE_LATENCY_METRIC = 'risk_graph_feature_ms';

export interface OnlineGraphFeatureResult {
  readonly transferId: string;
  readonly asOfMs: number;
  readonly features: GraphFeatures;
  readonly latencyMs: number;
}

export interface OnlineGraphFeatureBatchResult {
  readonly items: readonly {
    readonly transferId: string;
    readonly asOfMs: number;
    readonly features: GraphFeatures;
  }[];
  /** Queries Neo4j stopped on the read timeout: nothing stored for them (BL-458). */
  readonly failed: readonly GraphQuery[];
  readonly latencyMs: number;
}

/** In the one-by-one fallback, this many timeouts in a row end the batch (BL-458). */
export const MAX_CONSECUTIVE_TIMEOUTS = 3;

const INSERT_GRAPH_FEATURE_SQL = `
INSERT INTO public.graph_features (
  transfer_id,
  as_of_ms,
  in_graph,
  cycle_length,
  parallel_mule_count,
  dwell_time_min,
  forwarded_amount_match,
  receiver_onward_reach_7d
)
VALUES ($1::uuid, $2::bigint, $3::boolean, $4::int, $5::int, $6::int, $7::int, $8::int)
ON CONFLICT (transfer_id, as_of_ms) DO NOTHING
`.trim();

/**
 * Online graph feature service (plan §6.2, step G5).
 *
 * Computes the five graph features for one transfer (or a small batch) against Neo4j at a chosen
 * `asOfMs` cutoff and persists them idempotently into append-only `public.graph_features`.
 *
 * Isolation (AC #7): connects lazily only when `NEO4J_URI` is configured and resets its client on
 * failure so a stopped Neo4j never blocks startup or customer transfers.
 */
@Injectable()
export class GraphFeatureService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(GraphFeatureService.name);
  private client?: GraphQueryRunner & { close?: () => Promise<void> };
  private schemaEnsured = false;
  private initPromise?: Promise<GraphQueryRunner & { close?: () => Promise<void> }>;
  private readonly closeTimeoutMs = 5_000;

  constructor(
    @Inject(neo4jConfig.KEY) private readonly neo4jCfg: ConfigType<typeof neo4jConfig>,
    private readonly db: DataSource,
    @Optional() private readonly metrics?: MetricsService,
    @Optional() private readonly connectClient?: GraphClientConnector,
  ) {}

  get isEnabled(): boolean {
    return this.neo4jCfg.enabled;
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.resetClient();
  }

  private async getClient(): Promise<GraphQueryRunner & { close?: () => Promise<void> }> {
    if (this.client && this.schemaEnsured) return this.client;
    if (this.initPromise) return this.initPromise;
    const run = (async () => {
      if (!this.client) {
        if (this.connectClient) {
          this.client = await this.connectClient();
        } else {
          if (!this.neo4jCfg.uri || !this.neo4jCfg.password) {
            throw new Error('Neo4j is not configured');
          }
          this.client = await Neo4jGraphClient.connect({
            uri: this.neo4jCfg.uri,
            user: this.neo4jCfg.user,
            password: this.neo4jCfg.password,
            database: this.neo4jCfg.database,
            readTimeoutMs: this.neo4jCfg.readTimeoutMs,
          });
        }
        this.schemaEnsured = false;
      }
      if (!this.schemaEnsured) {
        await ensureGraphSchema(this.client);
        this.schemaEnsured = true;
      }
      return this.client;
    })();
    this.initPromise = run;
    try {
      return await run;
    } finally {
      if (this.initPromise === run) this.initPromise = undefined;
    }
  }

  private async resetClient(): Promise<void> {
    const current = this.client;
    this.client = undefined;
    this.schemaEnsured = false;
    this.initPromise = undefined;
    if (current?.close) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          current.close(),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, this.closeTimeoutMs);
            timer.unref();
          }),
        ]);
      } catch (error) {
        this.logger.warn(
          { errorName: (error as Error).name },
          'Failed to close Neo4j client cleanly during reset',
        );
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  private async persistRow(
    transferId: string,
    asOfMs: number,
    features: GraphFeatures,
  ): Promise<void> {
    await this.db.query(INSERT_GRAPH_FEATURE_SQL, [
      transferId,
      String(asOfMs),
      features.inGraph,
      features.cycleLength,
      features.parallelMuleCount,
      features.dwellTimeMin,
      features.forwardedAmountMatch,
      features.receiverOnwardReach7d,
    ]);
  }

  /** Computes the 5 graph features for one transfer online and persists into `graph_features`. */
  async computeOnline(transferId: string, asOfMs: number): Promise<OnlineGraphFeatureResult> {
    const started = performance.now();
    let features: GraphFeatures;
    try {
      const client = await this.getClient();
      features = await computeGraphFeaturesOne(client, transferId, asOfMs);
    } catch (error) {
      await this.resetClient();
      throw error;
    }
    const latencyMs = performance.now() - started;
    await this.persistRow(transferId, asOfMs, features);
    this.metrics?.recordDistribution(GRAPH_FEATURE_LATENCY_METRIC, latencyMs);
    return { transferId, asOfMs, features, latencyMs };
  }

  /**
   * Computes a batch of `(transferId, asOfMs)` queries in one Neo4j round-trip and persists them.
   * A query that Neo4j stops on its read timeout (BL-458) is returned in `failed`, not stored and not thrown:
   * the caller backs that transfer off, and the rest of the batch goes on.
   */
  async computeOnlineBatch(queries: readonly GraphQuery[]): Promise<OnlineGraphFeatureBatchResult> {
    if (queries.length === 0) {
      return { items: [], failed: [], latencyMs: 0 };
    }
    const started = performance.now();
    let computed: (GraphFeatures | undefined)[];
    try {
      const client = await this.getClient();
      computed = await this.computeIsolated(client, queries);
      if (computed.some(features => features !== undefined && !features.inGraph)) {
        // The callers only ask about edges of `v_graph_edges`: a missing one means the graph lost data,
        // and the answer is stored for good, so load it again before answering.
        this.logger.warn('Transfers missing from the graph; reloading it from PostgreSQL');
        await refillGraph(client, (sql, params) => this.db.query(sql, params));
        computed = await this.computeIsolated(client, queries);
      }
    } catch (error) {
      await this.resetClient();
      throw error;
    }
    const latencyMs = performance.now() - started;
    const items: OnlineGraphFeatureBatchResult['items'][number][] = [];
    const failed: GraphQuery[] = [];
    queries.forEach((query, index) => {
      const features = computed[index];
      if (features) items.push({ transferId: query.transferId, asOfMs: query.asOfMs, features });
      else failed.push(query);
    });
    for (const item of items) {
      await this.persistRow(item.transferId, item.asOfMs, item.features);
    }
    if (failed.length > 0) {
      this.logger.warn(
        { failed: failed.length, of: queries.length, timeoutMs: this.neo4jCfg.readTimeoutMs },
        'Graph feature queries stopped by the Neo4j read timeout; those transfers are retried later',
      );
    }
    if (items.length > 0) {
      this.metrics?.recordDistribution(GRAPH_FEATURE_LATENCY_METRIC, latencyMs / items.length);
    }
    return { items, failed, latencyMs };
  }

  /**
   * One round-trip for the whole batch. When Neo4j stops it on the read timeout, each query runs alone, so an
   * expensive transfer costs only itself; `undefined` marks a query that timed out alone. After
   * MAX_CONSECUTIVE_TIMEOUTS in a row the rest of the batch is not tried (also `undefined`): the graph is
   * slow for everyone, and the next poll comes back to them after their backoff. Any other error is thrown.
   */
  private async computeIsolated(
    client: GraphQueryRunner,
    queries: readonly GraphQuery[],
  ): Promise<(GraphFeatures | undefined)[]> {
    try {
      return await computeGraphFeaturesBatch(client, queries, queries.length);
    } catch (error) {
      if (!isNeo4jTimeout(error)) throw error;
      if (queries.length === 1) return [undefined];
    }
    const results: (GraphFeatures | undefined)[] = [];
    let consecutive = 0;
    for (const query of queries) {
      if (consecutive >= MAX_CONSECUTIVE_TIMEOUTS) {
        results.push(undefined);
        continue;
      }
      try {
        results.push(await computeGraphFeaturesOne(client, query.transferId, query.asOfMs));
        consecutive = 0;
      } catch (error) {
        if (!isNeo4jTimeout(error)) throw error;
        results.push(undefined);
        consecutive += 1;
      }
    }
    return results;
  }
}
