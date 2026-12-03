import type { DataSource } from 'typeorm';
import type { MetricsService } from '@common/metrics';
import type { MlFeatures } from '../ml/ml-features';
import {
  DELAYED_MARK_MS,
  DelayedGraphScoringService,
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
