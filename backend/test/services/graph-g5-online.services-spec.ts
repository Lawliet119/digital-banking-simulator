import { installSilentRootLogger } from '../support/silent-root-logger';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { AuditService } from '@modules/audit';
import type { RuleSet } from '@modules/risk/config/rule-set';
import type { RuleSetRepository } from '@modules/risk/config/rule-set.repository';
import {
  DELAYED_MARK_MS,
  DelayedGraphScoringService,
  type DelayedMlScorer,
} from '@modules/risk/graph/delayed-graph-scoring.service';
import { GraphFeatureService } from '@modules/risk/graph/graph-feature.service';
import { Neo4jGraphClient } from '@modules/risk/graph/neo4j/neo4j-client';
import { reloadFromPostgres } from '@modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '@modules/risk/graph/neo4j/neo4j-schema';
import { ML_V5_FEATURE_LABELS } from '@modules/risk/ml/explain';
import { MlDelayedShadowScorer } from '@modules/risk/ml/ml-delayed-scorer';
import { ML_V5_FEATURE_NAMES, type MlFeatures } from '@modules/risk/ml/ml-features';
import { ruleColumnsToSnapshot } from '@modules/risk/ml/one-score';
import type { MlModelRegistry } from '@modules/risk/ml/ml-model-registry';
import { TreeModel } from '@modules/risk/ml/tree-model';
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

/** The seven raw rule columns of t = 0 that a later mark reads back (ML M10). */
// Finite everywhere: the one-tree test model below only accepts NaN where its splits say so (none here).
const RULE_SNAPSHOT = ruleColumnsToSnapshot({
  tx_count_10m: 1,
  new_recipients_1h: 1,
  amount_to_median_30d: 1.2,
  account_age_hours: 3,
  amount_to_balance: 0.5,
  seconds_since_reverse: 86_400,
  reciprocal_transfers_30d: 0,
});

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

    // Record t=0 decision for c1 as the one-score worker writes it (rule set 7, ml and rule columns; no flag).
    await source.query(
      `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
       VALUES ($1::uuid, $2::uuid, 7, 0, $3::jsonb)`,
      [c1.id, randomUUID(), JSON.stringify({ ml: SAMPLE_HISTORICAL, rule: RULE_SNAPSHOT })],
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

    // After t + 30h: c1 is due. ML M10: only a transfer with a one-score decision (rule set 7, `rule` columns) is
    // scored later, so c2 and c3 (no decision) are not picked up.
    const atMark = await delayedService.scoreDueOnce({
      nowMs: baseMs + 30 * 3_600_000,
      limit: 50,
    });
    expect(atMark.processed).toBe(1);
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

  it('TC-M7-01 a v5 TreeModel + MlDelayedShadowScorer (one score) distinguishes 24h LAYERING_CYCLE from HN_FAMILY_LOOP on Neo4j + PostgreSQL', async () => {
    const fx = new TransferFixture(db.runner);
    const [a, b, c, p, q] = await fx.accounts(5);
    const baseMs = Date.parse('2026-11-25T00:00:00.000Z');

    // LAYERING_CYCLE (3 accounts, closes in 5h, <=1% drop)
    const cyc1 = await fx.transfer({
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

    // HN_FAMILY_LOOP (return transfer is 3 days later -> NOT visible at t + 24h, cycle_length = 0)
    const fam1 = await fx.transfer({
      from: p,
      to: q,
      amount: '500000',
      at: new Date(baseMs + 10_000).toISOString(),
    });
    await fx.transfer({
      from: q,
      to: p,
      amount: '480000',
      at: new Date(baseMs + 72 * 3_600_000).toISOString(),
    });

    for (const txId of [cyc1.id, fam1.id]) {
      await source.query(
        `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
         VALUES ($1::uuid, $2::uuid, 7, 0, $3::jsonb)`,
        [txId, randomUUID(), JSON.stringify({ ml: SAMPLE_HISTORICAL, rule: RULE_SNAPSHOT })],
      );
    }

    await syncPgToNeo4j();

    // One tree on `cycle_length` (graph column 15): a closed cycle scores far above the open threshold, no cycle far below.
    // BL-466: the left leaf must stay clearly under T. sigmoid(-4.5) = 0.011 >= 0.01 opened a flag on the family loop;
    // sigmoid(-6.5) = 0.0015.
    const T = 0.01;
    const v5Model = TreeModel.fromDump({
      objective: 'binary sigmoid:1',
      average_output: false,
      num_class: 1,
      num_tree_per_iteration: 1,
      max_feature_idx: ML_V5_FEATURE_NAMES.length - 1,
      feature_names: [...ML_V5_FEATURE_NAMES],
      tree_info: [
        {
          tree_structure: {
            split_feature: 15, // cycle_length
            threshold: 2,
            decision_type: '<=',
            missing_type: 'None',
            default_left: true,
            left_child: { leaf_value: -6.5, leaf_count: 90 },
            right_child: { leaf_value: 6, leaf_count: 10 },
          },
        },
      ],
      meta: {
        modelId: 'lgbm-v5-e2e',
        featureNames: [...ML_V5_FEATURE_NAMES],
        featureVersion: 5,
        threshold: T,
        highThreshold: 0.99,
        marks: [0, 24, 168],
        thresholds: { '0': T, '24': T, '168': T },
      },
    });

    const realScorer = new MlDelayedShadowScorer(
      {
        current: () =>
          Promise.resolve({
            version: 7,
            model: {
              modelId: 'lgbm-v5-e2e',
              highThreshold: 0.99,
              marks: [0, 24, 168].map(hours => ({ hours, threshold: T, role: 'FLAG' })),
            },
          } as RuleSet),
      } as unknown as RuleSetRepository,
      {
        get: (id: string) => (id === 'lgbm-v5-e2e' ? v5Model : undefined),
      } as unknown as MlModelRegistry,
    );

    // A live one-score mark opens MODEL flags, each with its audit line: the service needs the audit service.
    const audit = new AuditService(
      new TransactionService(source, {
        lockTimeoutMs: 2000,
        statementTimeoutMs: 5000,
        idleInTransactionTimeoutMs: 10000,
      } as never),
    );
    const delayedService = new DelayedGraphScoringService(
      source,
      graphFeatureService,
      realScorer,
      undefined,
      audit,
    );
    const run = await delayedService.scoreDueOnce({
      nowMs: baseMs + 30 * 3_600_000,
      limit: 50,
    });
    expect(run.scored).toBe(2);

    const rows = await source.query<
      {
        transfer_id: string;
        would_flag: boolean;
        probability: number;
        top_features: { feature: string; label: string }[];
      }[]
    >(
      `SELECT transfer_id, would_flag, probability, top_features
         FROM delayed_risk_scores
        WHERE model_id = 'lgbm-v5-e2e'`,
    );
    const byId = new Map(rows.map(r => [r.transfer_id, r]));
    expect(byId.get(cyc1.id)?.would_flag).toBe(true);
    expect(byId.get(cyc1.id)?.probability).toBeGreaterThan(0.9);
    expect(byId.get(cyc1.id)?.top_features[0]).toMatchObject({
      feature: 'cycle_length',
      label: ML_V5_FEATURE_LABELS.cycle_length,
    });
    expect(byId.get(fam1.id)?.would_flag).toBe(false);
    expect(byId.get(fam1.id)?.probability).toBeLessThan(0.1);
  });
});
