import type { DataSource } from 'typeorm';
import type { MetricsService } from '@common/metrics';
import type { MlFeatures } from '../ml/ml-features';
import type { AuditService } from '@modules/audit';
import {
  DELAYED_MARK_MS,
  DelayedGraphScoringService,
  type DelayedMlScore,
  type DelayedMlScorer,
} from './delayed-graph-scoring.service';
import type { GraphFeatureService } from './graph-feature.service';

const SAMPLE_HISTORICAL: MlFeatures = {
  amount_received: 1_000_000,
  amount_log: Math.log(1_000_000),
  time_of_day_risk: 0,
  time_delta_seconds: 120,
  velocity_count_1m: 1,
  velocity_count_1h: 2,
  velocity_sum_amount_1h: 2_000_000,
  velocity_spike_ratio: 0.5,
  amount_diff: 0,
  amount_diff_ratio: 0,
  unique_recipients_1h: 1,
  unique_recipients_24h: 2,
  unique_senders_to_account_24h: 1,
  is_first_time_interaction: 1,
  in_out_ratio: 0.5,
};

describe('DelayedGraphScoringService (G5 24h delayed mark)', () => {
  it('stays completely inactive when Neo4j is disabled (AC #7)', async () => {
    const db = { query: jest.fn() } as unknown as DataSource;
    const graphFeatures = { isEnabled: false } as unknown as GraphFeatureService;
    const service = new DelayedGraphScoringService(db, graphFeatures);

    service.onApplicationBootstrap();
    expect(service.isPolling).toBe(false);
    expect(await service.scoreDueOnce()).toEqual({ processed: 0, scored: 0, latencyMs: 0 });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('computes 24h graph features for due transfers and persists delayed shadow score', async () => {
    const t1 = '00000000-0000-4000-8000-000000000101';
    const t2 = '00000000-0000-4000-8000-000000000102';
    const at1 = 1_700_000_000_000;
    const at2 = 1_700_000_060_000;

    const insertedScores: unknown[][] = [];
    const db = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql.includes('FROM public.v_graph_edges')) {
          return Promise.resolve([
            { transfer_id: t1, at_ms: String(at1), ml_features: SAMPLE_HISTORICAL },
            { transfer_id: t2, at_ms: String(at2), ml_features: null },
          ]);
        }
        insertedScores.push(params);
        return Promise.resolve([]);
      }),
    } as unknown as DataSource;

    const graphFeatures = {
      isEnabled: true,
      computeOnlineBatch: jest.fn(() =>
        Promise.resolve({
          items: [
            {
              transferId: t1,
              asOfMs: at1 + DELAYED_MARK_MS,
              features: {
                inGraph: true,
                cycleLength: 3,
                parallelMuleCount: 0,
                dwellTimeMin: 60,
                forwardedAmountMatch: 1 as const,
                receiverOnwardReach7d: 2,
              },
            },
            {
              transferId: t2,
              asOfMs: at2 + DELAYED_MARK_MS,
              features: {
                inGraph: true,
                cycleLength: 0,
                parallelMuleCount: 0,
                dwellTimeMin: -1,
                forwardedAmountMatch: 0 as const,
                receiverOnwardReach7d: 0,
              },
            },
          ],
          latencyMs: 12.5,
        }),
      ),
    } as unknown as GraphFeatureService;

    const scorer: DelayedMlScorer = {
      scoreDelayed: jest.fn(() =>
        Promise.resolve({
          modelId: 'lgbm-v2-20261203',
          probability: 0.87,
          threshold: 0.5,
          wouldFlag: true,
          topFeatures: [{ feature: 'cycle_length', label: 'Độ dài chu trình', contribution: 1.4 }],
          inferenceMs: 0.4,
        }),
      ),
    };
    const metrics = { recordDistribution: jest.fn() } as unknown as MetricsService;

    const service = new DelayedGraphScoringService(db, graphFeatures, scorer, metrics);
    const result = await service.scoreDueOnce({ nowMs: at2 + DELAYED_MARK_MS + 1000, limit: 10 });

    expect(result).toEqual({ processed: 2, scored: 1, latencyMs: 12.5 });
    expect(graphFeatures.computeOnlineBatch).toHaveBeenCalledWith([
      { transferId: t1, asOfMs: at1 + DELAYED_MARK_MS },
      { transferId: t2, asOfMs: at2 + DELAYED_MARK_MS },
    ]);
    // Only t1 had feature_snapshot->'ml', so scorer ran once and inserted 1 row.
    expect(scorer.scoreDelayed).toHaveBeenCalledTimes(1);
    expect(insertedScores).toHaveLength(1);
    expect(insertedScores[0][0]).toBe(t1);
    expect(insertedScores[0][1]).toBe(String(at1 + DELAYED_MARK_MS));
    expect(insertedScores[0][2]).toBe('lgbm-v2-20261203');
    expect(insertedScores[0][3]).toBe(0.87);
    expect(insertedScores[0][5]).toBe(true);
    expect(metrics.recordDistribution).toHaveBeenCalledWith('risk_ml_delayed_inference_ms', 0.4);
  });

  it('isolates delayed ML scorer errors without losing computed graph_features', async () => {
    const t1 = '00000000-0000-4000-8000-000000000201';
    const at1 = 1_700_000_000_000;
    const db = {
      query: jest.fn((sql: string) => {
        if (sql.includes('FROM public.v_graph_edges')) {
          return Promise.resolve([
            { transfer_id: t1, at_ms: String(at1), ml_features: SAMPLE_HISTORICAL },
          ]);
        }
        return Promise.resolve([]);
      }),
    } as unknown as DataSource;

    const graphFeatures = {
      isEnabled: true,
      computeOnlineBatch: jest.fn(() =>
        Promise.resolve({
          items: [
            {
              transferId: t1,
              asOfMs: at1 + DELAYED_MARK_MS,
              features: {
                inGraph: true,
                cycleLength: 0,
                parallelMuleCount: 0,
                dwellTimeMin: -1,
                forwardedAmountMatch: 0 as const,
                receiverOnwardReach7d: 0,
              },
            },
          ],
          latencyMs: 4.2,
        }),
      ),
    } as unknown as GraphFeatureService;

    const brokenScorer: DelayedMlScorer = {
      scoreDelayed: jest.fn(() => Promise.reject(new Error('model boom'))),
    };

    const service = new DelayedGraphScoringService(db, graphFeatures, brokenScorer);
    const result = await service.scoreDueOnce({ nowMs: at1 + DELAYED_MARK_MS });
    expect(result).toEqual({ processed: 1, scored: 0, latencyMs: 4.2 });
  });

  it('rejects out-of-range limit', async () => {
    const db = { query: jest.fn() } as unknown as DataSource;
    const graphFeatures = { isEnabled: true } as unknown as GraphFeatureService;
    const service = new DelayedGraphScoringService(db, graphFeatures);
    await expect(service.scoreDueOnce({ limit: 0 })).rejects.toThrow(/limit/);
    await expect(service.scoreDueOnce({ limit: 1001 })).rejects.toThrow(/limit/);
  });
});

describe('DelayedGraphScoringService, live delayed ML (rule set version 5)', () => {
  const T1 = '00000000-0000-4000-8000-000000000301';
  const AT1 = 1_700_000_000_000;
  const GRAPH = {
    inGraph: true,
    cycleLength: 3,
    parallelMuleCount: 0,
    dwellTimeMin: 60,
    forwardedAmountMatch: 1 as const,
    receiverOnwardReach7d: 2,
  };

  function scoreOf(overrides: Partial<DelayedMlScore> = {}): DelayedMlScore {
    return {
      modelId: 'lgbm-v2-20261203',
      probability: 0.91,
      threshold: 0.105,
      wouldFlag: true,
      topFeatures: [{ feature: 'cycle_length', label: 'Độ dài chu trình', contribution: 1.4 }],
      inferenceMs: 0.3,
      live: true,
      ...overrides,
    };
  }

  /** `flagRows`: what `INSERT ... ON CONFLICT DO NOTHING RETURNING` gives back, [] when a flag exists. */
  function setup(options: { flagRows: unknown[]; scoreRows?: unknown[]; score: DelayedMlScore }) {
    const direct: { sql: string; params: unknown[] }[] = [];
    const inTransaction: { sql: string; params: unknown[] }[] = [];
    const manager = {
      query: jest.fn((sql: string, params: unknown[]) => {
        inTransaction.push({ sql, params });
        if (sql.includes('INTO public.fraud_flags')) return Promise.resolve(options.flagRows);
        if (sql.includes('INTO public.delayed_risk_scores')) {
          return Promise.resolve(options.scoreRows ?? [{ transfer_id: T1 }]);
        }
        return Promise.resolve([]);
      }),
    };
    const db = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql.includes('FROM public.v_graph_edges')) {
          return Promise.resolve([
            { transfer_id: T1, at_ms: String(AT1), ml_features: SAMPLE_HISTORICAL },
          ]);
        }
        direct.push({ sql, params });
        return Promise.resolve([{ transfer_id: T1 }]);
      }),
      transaction: jest.fn((run: (m: typeof manager) => Promise<unknown>) => run(manager)),
    } as unknown as DataSource;
    const graphFeatures = {
      isEnabled: true,
      computeOnlineBatch: jest.fn(() =>
        Promise.resolve({
          items: [{ transferId: T1, asOfMs: AT1 + DELAYED_MARK_MS, features: GRAPH }],
          latencyMs: 1,
        }),
      ),
    } as unknown as GraphFeatureService;
    const scorer: DelayedMlScorer = { scoreDelayed: jest.fn(() => Promise.resolve(options.score)) };
    const audit = { record: jest.fn(() => Promise.resolve()) };
    const service = new DelayedGraphScoringService(
      db,
      graphFeatures,
      scorer,
      undefined,
      audit as unknown as AuditService,
    );
    return { service, db, direct, inTransaction, audit };
  }

  const run = (service: DelayedGraphScoringService) =>
    service.scoreDueOnce({ nowMs: AT1 + DELAYED_MARK_MS + 1 });
  const outcomeOf = (call: { params: unknown[] } | undefined) => call?.params[7];

  it('TC-M7-80 at or above the threshold with no flag: opens a DELAYED_ML_V2 flag, stores OPENED, writes one audit line, in one transaction', async () => {
    const t = setup({ flagRows: [{ transfer_id: T1 }], score: scoreOf() });
    await expect(run(t.service)).resolves.toMatchObject({ processed: 1, scored: 1 });

    expect(t.db.transaction).toHaveBeenCalledTimes(1);
    expect(t.direct).toHaveLength(0); // nothing outside the transaction
    const flag = t.inTransaction.find(c => c.sql.includes('INTO public.fraud_flags'));
    expect(flag?.sql).toContain("'DELAYED_ML_V2'");
    expect(flag?.sql).toContain("'MEDIUM'");
    expect(flag?.sql).toContain('ON CONFLICT (transfer_id) DO NOTHING');
    expect(flag?.params.slice(0, 4)).toEqual([T1, 'lgbm-v2-20261203', 0.91, 0.105]);
    expect(flag?.sql).toContain('d.rule_set_version'); // the flag keeps the version of the decision it follows
    expect(JSON.parse(flag?.params[4] as string)).toHaveLength(1); // the top reasons are the evidence
    expect(
      outcomeOf(t.inTransaction.find(c => c.sql.includes('INTO public.delayed_risk_scores'))),
    ).toBe('OPENED');
    expect(t.audit.record).toHaveBeenCalledTimes(1);
    expect(t.audit.record).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        actor: null,
        role: 'worker',
        action: 'fraud.flagged_delayed',
        outcome: 'SUCCESS',
        target: { type: 'transfer', id: T1 },
        metadata: { count: 1 },
      }),
    );
  });

  it('TC-M7-81 the transfer already has a flag: no second flag, no audit line, the result is stored as CONFIRMED', async () => {
    const t = setup({ flagRows: [], score: scoreOf() });
    await run(t.service);
    expect(
      outcomeOf(t.inTransaction.find(c => c.sql.includes('INTO public.delayed_risk_scores'))),
    ).toBe('CONFIRMED');
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('TC-M7-82 below the threshold: stores NONE with one INSERT and no transaction, no flag', async () => {
    const t = setup({ flagRows: [], score: scoreOf({ probability: 0.01, wouldFlag: false }) });
    await run(t.service);
    expect(t.db.transaction).not.toHaveBeenCalled();
    expect(outcomeOf(t.direct[0])).toBe('NONE');
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('TC-M7-83 a shadow version (4) never flags, even above the threshold: SHADOW, no transaction', async () => {
    const t = setup({ flagRows: [], score: scoreOf({ live: false }) });
    await run(t.service);
    expect(t.db.transaction).not.toHaveBeenCalled();
    expect(outcomeOf(t.direct[0])).toBe('SHADOW');
    expect(t.audit.record).not.toHaveBeenCalled();
  });

  it('TC-M7-84 a result that was already stored rolls the flag back with it: the error leaves no half result', async () => {
    const t = setup({ flagRows: [{ transfer_id: T1 }], scoreRows: [], score: scoreOf() });
    await expect(run(t.service)).resolves.toMatchObject({ processed: 1, scored: 0 });
    expect(t.audit.record).not.toHaveBeenCalled(); // the audit line is after the check that threw
  });

  it('TC-M7-85 a failing audit write fails the whole transaction: the result is not counted as scored', async () => {
    const t = setup({ flagRows: [{ transfer_id: T1 }], score: scoreOf() });
    t.audit.record.mockRejectedValueOnce(new Error('audit boom'));
    await expect(run(t.service)).resolves.toMatchObject({ processed: 1, scored: 0 });
  });
});
