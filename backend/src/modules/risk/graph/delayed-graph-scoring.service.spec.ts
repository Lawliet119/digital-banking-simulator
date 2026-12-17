import type { DataSource } from 'typeorm';
import type { MetricsService } from '@common/metrics';
import type { MlFeatures } from '../ml/ml-features';
import type { AuditService } from '@modules/audit';
import {
  DELAYED_MARK_MS,
  DELAYED_RETRY_INTERVAL_MS,
  DELAYED_RETRY_WINDOW_MS,
  DelayedGraphScoringService,
  FIND_DUE_TRANSFERS_SQL,
  FIND_RETRY_TRANSFERS_SQL,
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

  it('uses the configured mark instead of 24 h', async () => {
    const query = jest.fn(() => Promise.resolve([]));
    const service = new DelayedGraphScoringService(
      { query } as unknown as DataSource,
      { isEnabled: true } as GraphFeatureService,
      undefined,
      undefined,
      undefined,
      { enabled: true, user: 'neo4j', database: 'neo4j', delayedMarkMs: 180_000 },
    );
    await service.scoreDueOnce({ nowMs: 1_000_000, limit: 10 });
    expect(query).toHaveBeenCalledWith(expect.any(String), [
      '180000',
      '1000000',
      10,
      false,
      [],
      '0',
    ]);
  });

  describe('BL-458 a transfer Neo4j stops on the read timeout', () => {
    const SLOW = '00000000-0000-4000-8000-000000000458';
    const FAST = '00000000-0000-4000-8000-000000000459';
    const AT = 1_700_000_000_000;
    const DUE_AT = AT + DELAYED_MARK_MS;

    function setupTimeout() {
      const dueCalls: unknown[][] = [];
      const db = {
        query: jest.fn((sql: string, params: unknown[]) => {
          if (sql === FIND_DUE_TRANSFERS_SQL) {
            dueCalls.push(params);
            const waiting = params[4] as string[];
            return Promise.resolve(
              [SLOW, FAST]
                .filter(id => !waiting.includes(`${id}|${DUE_AT}`))
                .map(id => ({ transfer_id: id, at_ms: String(AT), ml_features: null })),
            );
          }
          return Promise.resolve([]);
        }),
      } as unknown as DataSource;
      const graphFeatures = {
        isEnabled: true,
        computeOnlineBatch: jest.fn((queries: { transferId: string; asOfMs: number }[]) =>
          Promise.resolve({
            items: queries
              .filter(q => q.transferId !== SLOW)
              .map(q => ({ ...q, features: { inGraph: true } })),
            failed: queries.filter(q => q.transferId === SLOW),
            latencyMs: 1,
          }),
        ),
      } as unknown as GraphFeatureService;
      return {
        service: new DelayedGraphScoringService(db, graphFeatures),
        dueCalls,
        graphFeatures,
      };
    }

    it('TC-458-01 backs the slow transfer off and leaves it out of the next due query, the rest is processed', async () => {
      const t = setupTimeout();
      await expect(t.service.scoreDueOnce({ nowMs: DUE_AT + 1 })).resolves.toMatchObject({
        processed: 1,
      });
      expect(t.dueCalls[0][4]).toEqual([]);

      await t.service.scoreDueOnce({ nowMs: DUE_AT + 2 });
      expect(t.dueCalls[1][4]).toEqual([`${SLOW}|${DUE_AT}`]);
      expect(
        (t.graphFeatures.computeOnlineBatch as jest.Mock).mock.calls[1][0].map(
          (q: { transferId: string }) => q.transferId,
        ),
      ).toEqual([FAST]);
    });

    it('TC-458-02 the slow transfer comes back once its backoff is over', async () => {
      const t = setupTimeout();
      await t.service.scoreDueOnce({ nowMs: DUE_AT + 1 });
      await t.service.scoreDueOnce({ nowMs: DUE_AT + 1 + DELAYED_RETRY_INTERVAL_MS + 60_000 });
      expect(t.dueCalls[1][4]).toEqual([]);
    });
  });

  describe('due-query lower bound (decisions already worked through are not read again)', () => {
    const AT = 1_700_000_000_000;
    const DUE_AT = AT + DELAYED_MARK_MS;
    const SLACK = 60_000;
    const NOW = DUE_AT + 600_000;

    function setup(
      answer: (poll: number) => { id: string; atMs: number }[],
      fail = new Set<string>(),
    ) {
      const bounds: string[] = [];
      const db = {
        query: jest.fn((sql: string, params: unknown[]) => {
          if (sql !== FIND_DUE_TRANSFERS_SQL) return Promise.resolve([]);
          bounds.push(params[5] as string);
          const waiting = params[4] as string[];
          return Promise.resolve(
            answer(bounds.length)
              .filter(r => !waiting.includes(`${r.id}|${r.atMs + DELAYED_MARK_MS}`))
              .map(r => ({ transfer_id: r.id, at_ms: String(r.atMs), ml_features: null })),
          );
        }),
      } as unknown as DataSource;
      const graphFeatures = {
        isEnabled: true,
        computeOnlineBatch: jest.fn((queries: { transferId: string; asOfMs: number }[]) =>
          Promise.resolve({
            items: queries
              .filter(q => !fail.has(q.transferId))
              .map(q => ({ ...q, features: { inGraph: true } })),
            failed: queries.filter(q => fail.has(q.transferId)),
            latencyMs: 1,
          }),
        ),
      } as unknown as GraphFeatureService;
      return { service: new DelayedGraphScoringService(db, graphFeatures), bounds, fail };
    }

    it('starts from the beginning, then from the mark once everything due was processed', async () => {
      const t = setup(() => [{ id: 'a', atMs: AT }]);
      await t.service.scoreDueOnce({ nowMs: NOW });
      await t.service.scoreDueOnce({ nowMs: NOW + 1_000 });
      expect(t.bounds).toEqual(['0', String(NOW - DELAYED_MARK_MS - SLACK)]);
    });

    it('a full batch advances only to the last transfer it processed', async () => {
      const t = setup(() => [
        { id: 'a', atMs: AT },
        { id: 'b', atMs: AT + 5 },
      ]);
      await t.service.scoreDueOnce({ nowMs: NOW, limit: 2 });
      await t.service.scoreDueOnce({ nowMs: NOW, limit: 2 });
      expect(t.bounds[1]).toBe(String(AT + 5));
    });

    it('never passes a transfer the graph could not read, and moves on once it could', async () => {
      const t = setup(() => [{ id: 'slow', atMs: AT }], new Set(['slow']));
      await t.service.scoreDueOnce({ nowMs: NOW });
      await t.service.scoreDueOnce({ nowMs: NOW + 1_000 });
      expect(t.bounds[1]).toBe(String(AT)); // held at the unread transfer
      t.fail.clear();
      await t.service.scoreDueOnce({ nowMs: NOW + DELAYED_RETRY_INTERVAL_MS + 2_000 });
      await t.service.scoreDueOnce({ nowMs: NOW + DELAYED_RETRY_INTERVAL_MS + 3_000 });
      expect(Number(t.bounds[3])).toBeGreaterThan(AT);
    });

    it('reads the whole history again after an hour', async () => {
      const t = setup(() => []);
      await t.service.scoreDueOnce({ nowMs: NOW });
      await t.service.scoreDueOnce({ nowMs: NOW + 1_000 });
      await t.service.scoreDueOnce({ nowMs: NOW + 3_600_000 });
      expect(t.bounds[1]).not.toBe('0');
      expect(t.bounds[2]).toBe('0');
    });
  });

  it('TC-458-03 the due-age gauge reads the oldest due transfer of every mark, 0 when none waits', async () => {
    const statements: string[] = [];
    let rows: { at_ms: string }[] = [];
    const manager = {
      query: jest.fn((sql: string) => {
        statements.push(sql);
        return Promise.resolve(sql === FIND_DUE_TRANSFERS_SQL ? rows : []);
      }),
    };
    const db = {
      query: jest.fn(),
      transaction: jest.fn((run: (m: typeof manager) => Promise<unknown>) => run(manager)),
    } as unknown as DataSource;
    const scorer: DelayedMlScorer = {
      scoreDelayed: jest.fn(),
      activeMarks: jest.fn(() => Promise.resolve([24, 168] as const)),
    };
    const service = new DelayedGraphScoringService(
      db,
      { isEnabled: true } as GraphFeatureService,
      scorer,
      undefined,
      undefined,
      {
        enabled: true,
        user: 'neo4j',
        database: 'neo4j',
        delayedMarkMs: 180_000,
        delayedMark168Ms: 1_260_000,
      },
    );
    const now = 10_000_000;
    expect(await service.oldestDueAgeSeconds(now)).toBe(0);
    expect(statements).toContain('SET LOCAL statement_timeout = 2000');

    rows = [{ at_ms: String(now - 1_260_000 - 95_000) }];
    // The same row comes back for both marks here; the 24-hour reading of it is the older one.
    expect(await service.oldestDueAgeSeconds(now)).toBe(
      Math.round((1_260_000 + 95_000 - 180_000) / 1000),
    );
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
        if (sql.includes('FROM public.graph_features gf')) return Promise.resolve([]);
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
        if (sql.includes('FROM public.graph_features gf')) return Promise.resolve([]);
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

describe('DelayedGraphScoringService, a result that failed after its graph features were stored', () => {
  const T1 = '00000000-0000-4000-8000-000000000401';
  const T2 = '00000000-0000-4000-8000-000000000402';
  const AT1 = 1_700_000_000_000;
  const MARK = AT1 + DELAYED_MARK_MS;
  const STORED = {
    inGraph: true,
    cycleLength: 3,
    parallelMuleCount: 0,
    dwellTimeMin: 60,
    forwardedAmountMatch: 1 as const,
    receiverOnwardReach7d: 2,
  };
  const storedRow = (transferId: string) => ({
    transfer_id: transferId,
    as_of_ms: String(MARK),
    offset_ms: String(DELAYED_MARK_MS),
    in_graph: true,
    cycle_length: 3,
    parallel_mule_count: 0,
    dwell_time_min: 60,
    forwarded_amount_match: 1,
    receiver_onward_reach_7d: 2,
    ml_features: SAMPLE_HISTORICAL,
  });
  const LIVE: DelayedMlScore = {
    modelId: 'lgbm-v2-20261203',
    probability: 0.91,
    threshold: 0.105,
    wouldFlag: true,
    topFeatures: [{ feature: 'cycle_length', label: 'Độ dài chu trình', contribution: 1.4 }],
    inferenceMs: 0.3,
    live: true,
  };

  /**
   * `due`: rows of the 24-hour query; `retry`: rows of the retry query (the stored features).
   * `scores`: what the scorer does on each call in turn.
   */
  function setup(options: {
    due: unknown[];
    retry: () => unknown[];
    scores: (() => Promise<DelayedMlScore | null>)[];
    auditFails?: number;
  }) {
    const retryCalls: unknown[][] = [];
    const stored: { transferId: unknown; outcome: unknown }[] = [];
    const manager = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql.includes('INTO public.fraud_flags')) return Promise.resolve([{ transfer_id: T1 }]);
        if (sql.includes('INTO public.delayed_risk_scores')) {
          stored.push({ transferId: params[0], outcome: params[7] });
          return Promise.resolve([{ transfer_id: params[0] }]);
        }
        return Promise.resolve([]);
      }),
    };
    const db = {
      query: jest.fn((sql: string, params: unknown[]) => {
        // The real query stops returning a transfer once its graph features are stored.
        if (sql.includes('FROM public.v_graph_edges'))
          return Promise.resolve(options.due.splice(0));
        if (sql.includes('FROM public.graph_features gf')) {
          retryCalls.push(params);
          const waiting = params[1] as string[]; // $2: the "transfer|as_of_ms" keys, left out by the real SQL
          return Promise.resolve(
            options.retry().filter(row => {
              const r = row as { transfer_id: string; as_of_ms: string };
              return !waiting.includes(`${r.transfer_id}|${r.as_of_ms}`);
            }),
          );
        }
        return Promise.resolve([]);
      }),
      transaction: jest.fn(async (run: (m: typeof manager) => Promise<unknown>) => {
        const before = stored.length;
        try {
          return await run(manager);
        } catch (error) {
          stored.length = before; // rolled back
          throw error;
        }
      }),
    } as unknown as DataSource;
    const graphFeatures = {
      isEnabled: true,
      computeOnlineBatch: jest.fn((queries: { transferId: string; asOfMs: number }[]) =>
        Promise.resolve({
          items: queries.map(q => ({ ...q, features: STORED })),
          latencyMs: 1,
        }),
      ),
    } as unknown as GraphFeatureService;
    let call = 0;
    const scorer: DelayedMlScorer = {
      scoreDelayed: jest.fn(() => options.scores[Math.min(call++, options.scores.length - 1)]()),
    };
    let auditFails = options.auditFails ?? 0;
    const audit = {
      record: jest.fn(() =>
        auditFails-- > 0 ? Promise.reject(new Error('audit boom')) : Promise.resolve(),
      ),
    };
    const service = new DelayedGraphScoringService(
      db,
      graphFeatures,
      scorer,
      undefined,
      audit as unknown as AuditService,
    );
    return { service, scorer, graphFeatures, retryCalls, stored };
  }

  const boom = () => Promise.reject(new Error('model boom'));
  const ok = () => Promise.resolve(LIVE);

  it('TC-M7-86 a scorer that failed at the mark is retried from the STORED graph features, without Neo4j', async () => {
    let retryRows: unknown[] = [];
    const t = setup({
      due: [{ transfer_id: T1, at_ms: String(AT1), ml_features: SAMPLE_HISTORICAL }],
      retry: () => retryRows,
      scores: [boom, ok],
    });
    await expect(t.service.scoreDueOnce({ nowMs: MARK + 1 })).resolves.toMatchObject({
      processed: 1,
      scored: 0,
    });
    expect(t.stored).toEqual([]);

    // The row is in backoff for 5 minutes: the next retry pass leaves it out in SQL.
    expect(t.retryCalls[0][1]).toEqual([`${T1}|${MARK}`]);

    retryRows = [storedRow(T1)];
    const later = MARK + 1 + DELAYED_RETRY_INTERVAL_MS + 60_000;
    (t.graphFeatures.computeOnlineBatch as jest.Mock).mockClear();
    await expect(t.service.scoreDueOnce({ nowMs: later })).resolves.toMatchObject({ scored: 1 });
    expect(t.stored).toEqual([{ transferId: T1, outcome: 'OPENED' }]);
    expect(t.retryCalls[1][1]).toEqual([]); // backoff over
    expect(t.scorer.scoreDelayed).toHaveBeenLastCalledWith({
      transferId: T1,
      asOfMs: MARK,
      historical: SAMPLE_HISTORICAL,
      graph: STORED,
      markHours: 24,
    });
  });

  it('TC-M7-87 a failed audit line rolls the flag back and the next retry pass opens it', async () => {
    let retryRows: unknown[] = [];
    const t = setup({
      due: [{ transfer_id: T1, at_ms: String(AT1), ml_features: SAMPLE_HISTORICAL }],
      retry: () => retryRows,
      scores: [ok],
      auditFails: 1,
    });
    await t.service.scoreDueOnce({ nowMs: MARK + 1 });
    expect(t.stored).toEqual([]);
    retryRows = [storedRow(T1)];
    await t.service.scoreDueOnce({ nowMs: MARK + 1 + 2 * DELAYED_RETRY_INTERVAL_MS });
    expect(t.stored).toEqual([{ transferId: T1, outcome: 'OPENED' }]);
  });

  it('TC-M7-88 the retry pass runs at most once per interval, not on every poll', async () => {
    const t = setup({ due: [], retry: () => [], scores: [ok] });
    await t.service.scoreDueOnce({ nowMs: MARK });
    await t.service.scoreDueOnce({ nowMs: MARK + 30_000 });
    expect(t.retryCalls).toHaveLength(1);
    await t.service.scoreDueOnce({ nowMs: MARK + DELAYED_RETRY_INTERVAL_MS });
    expect(t.retryCalls).toHaveLength(2);
    expect(t.retryCalls[1][0]).toBe(
      String(MARK + DELAYED_RETRY_INTERVAL_MS - DELAYED_RETRY_WINDOW_MS),
    );
  });

  it('TC-M7-89 a rule set without a delayed model stops the retry pass at the first row', async () => {
    const t = setup({
      due: [],
      retry: () => [storedRow(T1), storedRow(T2)],
      scores: [() => Promise.resolve(null)],
    });
    await expect(t.service.scoreDueOnce({ nowMs: MARK })).resolves.toMatchObject({ scored: 0 });
    expect(t.scorer.scoreDelayed).toHaveBeenCalledTimes(1);
  });

  it('TC-M7-98 a transfer that keeps failing waits longer each time and never blocks the others', async () => {
    let retryRows: unknown[] = [storedRow(T1), storedRow(T2)];
    const t = setup({ due: [], retry: () => retryRows, scores: [boom, ok, boom] });
    // Pass 1: T1 fails (5 minutes of backoff), T2 behind it is still scored.
    await expect(t.service.scoreDueOnce({ nowMs: MARK })).resolves.toMatchObject({ scored: 1 });
    expect(t.stored).toEqual([{ transferId: T2, outcome: 'OPENED' }]);
    retryRows = [storedRow(T1)];
    // Pass 2, 5 minutes later: the backoff is over, T1 fails again (10 minutes now).
    await t.service.scoreDueOnce({ nowMs: MARK + DELAYED_RETRY_INTERVAL_MS });
    expect(t.retryCalls[1][1]).toEqual([]);
    // Pass 3, 5 minutes later again: T1 is still waiting and is left out in SQL.
    await t.service.scoreDueOnce({ nowMs: MARK + 2 * DELAYED_RETRY_INTERVAL_MS });
    expect(t.retryCalls[2][1]).toEqual([`${T1}|${MARK}`]);
    expect(t.scorer.scoreDelayed).toHaveBeenCalledTimes(3);
  });
});

describe('FIND_RETRY_TRANSFERS_SQL', () => {
  it('only takes transfers that had a t = 0 ML snapshot and have no stored result, and honours the backoff list', () => {
    expect(FIND_RETRY_TRANSFERS_SQL).toContain("jsonb_typeof(d.feature_snapshot->'ml') = 'object'");
    expect(FIND_RETRY_TRANSFERS_SQL).toContain('FROM public.delayed_risk_scores s');
    expect(FIND_RETRY_TRANSFERS_SQL).toContain(
      "NOT ((gf.transfer_id::text || '|' || gf.as_of_ms::text) = ANY($2::text[]))",
    );
    // A transfer whose flag was reviewed is closed: no retry for it either (ML M9).
    expect(FIND_RETRY_TRANSFERS_SQL).toContain("rf.review_status <> 'OPEN'");
  });
});

describe('ML M9 DelayedGraphScoringService scores the 24-hour and the 168-hour mark', () => {
  const T1 = '00000000-0000-4000-8000-000000000501';
  const AT = 1_700_000_000_000;
  const DAY = 180_000; // compressed 24 h
  const WEEK = 1_260_000; // compressed 168 h
  const GRAPH = {
    inGraph: true,
    cycleLength: 4,
    parallelMuleCount: 0,
    dwellTimeMin: 5,
    forwardedAmountMatch: 1 as const,
    receiverOnwardReach7d: 1,
  };
  const config = {
    enabled: true,
    user: 'neo4j',
    database: 'neo4j',
    delayedMarkMs: DAY,
    delayedMark168Ms: WEEK,
  };

  function setup(marks: (24 | 168)[], hit = true) {
    const dueCalls: unknown[][] = [];
    const inserted: unknown[][] = [];
    const flagParams: unknown[][] = [];
    const manager = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql.includes('INTO public.fraud_flags')) {
          flagParams.push(params);
          return Promise.resolve([{ transfer_id: T1 }]);
        }
        if (sql.includes('INTO public.delayed_risk_scores')) {
          inserted.push(params);
          return Promise.resolve([{ transfer_id: T1 }]);
        }
        return Promise.resolve([]);
      }),
    };
    const db = {
      query: jest.fn((sql: string, params: unknown[]) => {
        if (sql.includes('FROM public.v_graph_edges')) {
          dueCalls.push(params);
          return Promise.resolve(
            // Each mark finds the transfer once, as the real NOT EXISTS on graph_features does.
            dueCalls.length <= marks.length
              ? [{ transfer_id: T1, at_ms: String(AT), ml_features: SAMPLE_HISTORICAL }]
              : [],
          );
        }
        return Promise.resolve([]);
      }),
      transaction: jest.fn((run: (m: typeof manager) => Promise<unknown>) => run(manager)),
    } as unknown as DataSource;
    const graphFeatures = {
      isEnabled: true,
      computeOnlineBatch: jest.fn((queries: { transferId: string; asOfMs: number }[]) =>
        Promise.resolve({ items: queries.map(q => ({ ...q, features: GRAPH })), latencyMs: 2 }),
      ),
    } as unknown as GraphFeatureService;
    const scorer: DelayedMlScorer = {
      activeMarks: () => Promise.resolve(marks),
      scoreDelayed: jest.fn((input: { markHours?: 24 | 168 }) =>
        Promise.resolve({
          modelId: 'lgbm-v3-20261204',
          probability: hit ? 0.5 : 0.001,
          threshold: input.markHours === 168 ? 0.02 : 0.015,
          wouldFlag: hit,
          topFeatures: [{ feature: 'as_of_hours', label: 'Số giờ', contribution: 1 }],
          inferenceMs: 0.2,
          live: true,
          markHours: input.markHours,
          flagSource: 'DELAYED_ML_V3' as const,
        }),
      ),
    };
    const audit = { record: jest.fn(() => Promise.resolve()) };
    const service = new DelayedGraphScoringService(
      db,
      graphFeatures,
      scorer,
      undefined,
      audit as unknown as AuditService,
      config,
    );
    return { service, scorer, graphFeatures, dueCalls, inserted, flagParams };
  }

  it('TC-M9-40 asks for each mark with its own length, computes the graph at t + mark, scores each once', async () => {
    const t = setup([24, 168]);
    const result = await t.service.scoreDueOnce({ nowMs: AT + WEEK + 1, limit: 10 });
    expect(t.dueCalls.map(c => c[0])).toEqual([String(DAY), String(WEEK)]);
    expect(
      (t.graphFeatures.computeOnlineBatch as jest.Mock).mock.calls.map(
        (c: [{ asOfMs: number }[]]) => c[0][0].asOfMs,
      ),
    ).toEqual([AT + DAY, AT + WEEK]);
    expect(
      (t.scorer.scoreDelayed as jest.Mock).mock.calls.map(
        (c: [{ markHours: number }]) => c[0].markHours,
      ),
    ).toEqual([24, 168]);
    expect(result).toMatchObject({ processed: 2, scored: 2 });
  });

  it('TC-M9-41 stores mark_hours with each result and opens the flag with the v3 source', async () => {
    const t = setup([24, 168]);
    await t.service.scoreDueOnce({ nowMs: AT + WEEK + 1, limit: 10 });
    expect(t.inserted.map(p => p[8])).toEqual([24, 168]);
    expect(t.inserted.map(p => p[1])).toEqual([String(AT + DAY), String(AT + WEEK)]);
    expect(t.flagParams.every(p => p[5] === 'DELAYED_ML_V3')).toBe(true);
  });

  it('TC-M9-42 under a scorer with only the 24-hour mark (versions 4 and 5) the 168-hour query is never made', async () => {
    const t = setup([24]);
    await t.service.scoreDueOnce({ nowMs: AT + WEEK + 1, limit: 10 });
    expect(t.dueCalls.map(c => c[0])).toEqual([String(DAY)]);
  });

  it('TC-M9-43 the due query leaves out a transfer whose flag was reviewed (closed) and keeps the history', () => {
    expect(FIND_DUE_TRANSFERS_SQL).toContain("rf.review_status <> 'OPEN'");
    expect(FIND_DUE_TRANSFERS_SQL).not.toMatch(/DELETE|UPDATE/i);
  });

  it('TC-M9-44 a failure of one mark does not put the other mark of the same transfer in backoff', async () => {
    const t = setup([24, 168]);
    (t.scorer.scoreDelayed as jest.Mock).mockRejectedValueOnce(new Error('boom'));
    const result = await t.service.scoreDueOnce({ nowMs: AT + WEEK + 1, limit: 10 });
    expect(result).toMatchObject({ processed: 2, scored: 1 });
    expect(t.inserted.map(p => p[8])).toEqual([168]);
  });

  it('TC-M10-55 a MODEL result keeps the score of its own mark: the flag gets that score and mark, the row stores it', async () => {
    const t = setup([24, 168]);
    (t.scorer.scoreDelayed as jest.Mock).mockImplementation((input: { markHours?: 24 | 168 }) =>
      Promise.resolve({
        modelId: 'lgbm-v5-20261205-s20261206',
        probability: 0.5,
        threshold: 0.0031,
        wouldFlag: true,
        topFeatures: [],
        inferenceMs: 0.2,
        live: true,
        markHours: input.markHours,
        flagSource: 'MODEL' as const,
        score: input.markHours === 168 ? 83 : 61,
      }),
    );
    await t.service.scoreDueOnce({ nowMs: AT + WEEK + 1, limit: 10 });
    expect(t.inserted.map(p => [p[8], p[9]])).toEqual([
      [24, 61],
      [168, 83],
    ]);
    // INSERT_MODEL_FLAG_SQL: $6 the score of the mark, $7 the mark.
    expect(t.flagParams.map(p => [p[5], p[6]])).toEqual([
      [61, 24],
      [83, 168],
    ]);
  });

  it('TC-M10-56 both queries leave out a decision without the raw rule columns, and hand the columns over', () => {
    expect(FIND_DUE_TRANSFERS_SQL).toContain("d.feature_snapshot ? 'rule'");
    expect(FIND_RETRY_TRANSFERS_SQL).toContain("d.feature_snapshot ? 'rule'");
    expect(FIND_DUE_TRANSFERS_SQL).toContain("d.feature_snapshot->'rule' AS rule_features");
    expect(FIND_RETRY_TRANSFERS_SQL).toContain("d.feature_snapshot->'rule' AS rule_features");
  });
});
