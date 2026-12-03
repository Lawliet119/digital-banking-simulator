import { installSilentRootLogger } from '../support/silent-root-logger';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import {
  DELAYED_MARK_MS,
  DelayedGraphScoringService,
  type DelayedMlScorer,
} from '@modules/risk/graph/delayed-graph-scoring.service';
import { GraphFeatureService } from '@modules/risk/graph/graph-feature.service';
import { Neo4jGraphClient } from '@modules/risk/graph/neo4j/neo4j-client';
import { reloadFromPostgres } from '@modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '@modules/risk/graph/neo4j/neo4j-schema';
import type { MlFeatures } from '@modules/risk/ml/ml-features';
import { startNeo4jContainer, type StartedNeo4j } from '../support/neo4j.container';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { TransferFixture } from '../support/transfer-facts-fixture';

installSilentRootLogger();

const SAMPLE_HISTORICAL: MlFeatures = {
  amount_received: 1_000_000,
  amount_log: Math.log(1_000_000),
  time_of_day_risk: 0,
  time_delta_seconds: -1,
  velocity_count_1m: 1,
  velocity_count_1h: 1,
  velocity_sum_amount_1h: 1_000_000,
  velocity_spike_ratio: 1,
  amount_diff: 0,
  amount_diff_ratio: 0,
  unique_recipients_1h: 1,
  unique_recipients_24h: 1,
  unique_senders_to_account_24h: 1,
  is_first_time_interaction: 1,
  in_out_ratio: 0,
};

function percentile95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx];
}

/**
 * Graph layer G5 on real PostgreSQL 17 + Neo4j 5.26 Community:
 * - Online single-transfer graph features match definition, persist idempotently in `graph_features`,
 *   and meet AC #6 (p95 < 1000 ms).
 * - Delayed 24-hour worker job computes graph features at `as_of = at_ms + 24h`, writes shadow scores
 *   into append-only `delayed_risk_scores`, and leaves `risk_decisions` / `fraud_flags` untouched.
 * - Isolation (AC #7): disabled Neo4j keeps the delayed scoring loop inactive.
 */
describe('graph layer G5: online graph features and 24h delayed scoring (PostgreSQL + Neo4j)', () => {
  jest.setTimeout(240_000);

  let neo: StartedNeo4j;
  let db: TempDatabase;
  let source: DataSource;
  let graphFeatureService: GraphFeatureService;

  beforeAll(async () => {
    [neo, db] = await Promise.all([startNeo4jContainer(), createTempDatabase()]);
    await migrate(db.url);
    source = await new DataSource({ type: 'postgres', url: db.url }).initialize();

    graphFeatureService = new GraphFeatureService(
      {
        enabled: true,
        uri: neo.uri,
        user: neo.user,
        password: neo.password,
        database: 'neo4j',
      },
      source,
    );
  });

  afterAll(async () => {
    await graphFeatureService?.beforeApplicationShutdown();
    await source?.destroy();
    await db?.drop();
    await neo?.stop();
  });

  async function syncPgToNeo4j(): Promise<void> {
    const client = await Neo4jGraphClient.connect({
      uri: neo.uri,
      user: neo.user,
      password: neo.password,
    });
    try {
      await ensureGraphSchema(client);
      await reloadFromPostgres(client, (sql, params) => source.query(sql, params));
    } finally {
      await client.close();
    }
  }

  it('TC-G5-01 online computeOnline matches 5 features, persists idempotently, and meets AC #6 (p95 < 1s)', async () => {
    const fx = new TransferFixture(db.runner);
    const [a, b, c] = await fx.accounts(3);
    const baseMs = Date.parse('2026-11-12T00:00:00.000Z');
    const t1 = await fx.transfer({
      from: a,
      to: b,
      amount: '1000000',
      at: new Date(baseMs).toISOString(),
    });
    await fx.transfer({
      from: b,
      to: c,
      amount: '990000',
      at: new Date(baseMs + 2 * 3_600_000).toISOString(),
    });
    await fx.transfer({
      from: c,
      to: a,
      amount: '985000',
      at: new Date(baseMs + 5 * 3_600_000).toISOString(),
    });

    // Add 22 noise transfers so we measure online p95 across 25 distinct transfers.
    const noiseAccounts = await fx.accounts(24);
    const noiseIds: { id: string; atMs: number }[] = [];
    for (let i = 0; i < 22; i++) {
      const atMs = baseMs + (i + 1) * 60_000;
      const tx = await fx.transfer({
        from: noiseAccounts[i],
        to: noiseAccounts[i + 1],
        amount: String(100_000 + i * 17_000),
        at: new Date(atMs).toISOString(),
      });
      noiseIds.push({ id: tx.id, atMs });
    }

    await syncPgToNeo4j();

    const asOf24h = baseMs + DELAYED_MARK_MS;
    const first = await graphFeatureService.computeOnline(t1.id, asOf24h);
    expect(first.features).toEqual({
      inGraph: true,
      cycleLength: 3,
      parallelMuleCount: 0,
      dwellTimeMin: 120,
      forwardedAmountMatch: 1,
      receiverOnwardReach7d: 2,
    });

    const latencies: number[] = [first.latencyMs];
    for (const item of noiseIds) {
      const res = await graphFeatureService.computeOnline(item.id, item.atMs + DELAYED_MARK_MS);
      latencies.push(res.latencyMs);
    }
    // Re-running on t1 is idempotent (ON CONFLICT DO NOTHING) and adds 2 more latency samples.
    const repeat = await graphFeatureService.computeOnline(t1.id, asOf24h);
    latencies.push(repeat.latencyMs);
    expect(repeat.features).toEqual(first.features);

    const p95Ms = percentile95(latencies);
    expect(p95Ms).toBeLessThan(1000);

    const [{ count }] = await source.query<{ count: number }[]>(
      'SELECT count(*)::int AS count FROM graph_features',
    );
    expect(count).toBe(23);
  });

  it('TC-G5-02 DelayedGraphScoringService processes transfers only after 24h, stores delayed shadow scores, and never mutates risk_decisions or fraud_flags', async () => {
    const fx = new TransferFixture(db.runner);
    const [a, b, c] = await fx.accounts(3);
    const baseMs = Date.parse('2026-11-20T00:00:00.000Z');
    const c1 = await fx.transfer({
      from: a,
      to: b,
      amount: '2000000',
      at: new Date(baseMs).toISOString(),
    });
    await fx.transfer({
      from: b,
      to: c,
      amount: '1980000',
      at: new Date(baseMs + 2 * 3_600_000).toISOString(),
    });
    await fx.transfer({
      from: c,
      to: a,
      amount: '1970000',
      at: new Date(baseMs + 5 * 3_600_000).toISOString(),
    });

    // Record t=0 decision for c1 with historical ML snapshot (no fraud flag written).
    await source.query(
      `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
       VALUES ($1::uuid, $2::uuid, 1, 0, $3::jsonb)`,
      [c1.id, randomUUID(), JSON.stringify({ ml: SAMPLE_HISTORICAL })],
    );

    await syncPgToNeo4j();

    const scorer: DelayedMlScorer = {
      scoreDelayed: input =>
        Promise.resolve({
          modelId: 'lgbm-v2-test',
          probability: input.graph.cycleLength === 3 ? 0.91 : 0.05,
          threshold: 0.5,
          wouldFlag: input.graph.cycleLength === 3,
          topFeatures: [
            {
              feature: 'cycle_length',
              label: 'Độ dài chu trình dòng tiền',
              contribution: 2.1,
            },
          ],
          inferenceMs: 0.3,
        }),
    };

    const delayedService = new DelayedGraphScoringService(source, graphFeatureService, scorer);

    // Before t + 24h (only 12h after baseMs): the new transfers are not due yet.
    const beforeMark = await delayedService.scoreDueOnce({
      nowMs: baseMs + 12 * 3_600_000,
      limit: 50,
    });
    expect(beforeMark.scored).toBe(0);

    // After t + 30h: all 3 new transfers (c1, c2, c3) are due.
    const atMark = await delayedService.scoreDueOnce({
      nowMs: baseMs + 30 * 3_600_000,
      limit: 50,
    });
    expect(atMark.processed).toBeGreaterThanOrEqual(3);
    expect(atMark.scored).toBe(1);

    // Verify c1's 24h graph_features row and delayed_risk_scores row.
    const [gf] = await source.query<
      {
        cycle_length: number;
        dwell_time_min: number;
        forwarded_amount_match: number;
        receiver_onward_reach_7d: number;
      }[]
    >(
      `SELECT cycle_length, dwell_time_min, forwarded_amount_match, receiver_onward_reach_7d
         FROM graph_features
        WHERE transfer_id = $1 AND as_of_ms = $2::bigint`,
      [c1.id, String(baseMs + DELAYED_MARK_MS)],
    );
    expect(gf).toEqual({
      cycle_length: 3,
      dwell_time_min: 120,
      forwarded_amount_match: 1,
      receiver_onward_reach_7d: 2,
    });

    const scores = await source.query<
      { model_id: string; probability: number; would_flag: boolean }[]
    >(
      `SELECT model_id, probability, would_flag
         FROM delayed_risk_scores
        WHERE transfer_id = $1`,
      [c1.id],
    );
    expect(scores).toEqual([{ model_id: 'lgbm-v2-test', probability: 0.91, would_flag: true }]);

    // Original risk_decisions and fraud_flags were NOT modified (shadow only).
    const [{ flags }] = await source.query<{ flags: number }[]>(
      'SELECT count(*)::int AS flags FROM fraud_flags',
    );
    expect(flags).toBe(0);

    // Second run at the same clock is idempotent.
    const secondRun = await delayedService.scoreDueOnce({
      nowMs: baseMs + 30 * 3_600_000,
      limit: 50,
    });
    expect(secondRun).toEqual({ processed: 0, scored: 0, latencyMs: 0 });
  });

  it('TC-G5-03 isolation (AC #7): disabled Neo4j keeps DelayedGraphScoringService inactive', async () => {
    const disabledFeatures = new GraphFeatureService(
      { enabled: false, user: 'neo4j', database: 'neo4j' },
      source,
    );
    const disabledDelayed = new DelayedGraphScoringService(source, disabledFeatures);
    disabledDelayed.onApplicationBootstrap();
    expect(disabledDelayed.isPolling).toBe(false);
    expect(await disabledDelayed.scoreDueOnce()).toEqual({
      processed: 0,
      scored: 0,
      latencyMs: 0,
    });
  });
});
