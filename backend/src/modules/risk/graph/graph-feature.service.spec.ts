import neo4j from 'neo4j-driver';
import type { DataSource } from 'typeorm';
import type { MetricsService } from '@common/metrics';
import { GraphAsOfError, NOT_IN_GRAPH } from './graph-features';
import { GRAPH_FEATURE_LATENCY_METRIC, GraphFeatureService } from './graph-feature.service';
import type { GraphQueryRunner } from './neo4j/neo4j-client';

function makeRecord(map: Record<string, unknown>) {
  return {
    get: (key: string) => map[key],
  };
}

describe('GraphFeatureService (G5 online mode)', () => {
  const neoEnabled = {
    enabled: true,
    uri: 'bolt://localhost:7687',
    user: 'neo4j',
    password: 'secret',
    database: 'neo4j',
  };

  it('computes 5 features online, persists into graph_features, and records latency metric', async () => {
    const queries: { sql: string; params: unknown[] }[] = [];
    const db = {
      query: jest.fn((sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return Promise.resolve([]);
      }),
    } as unknown as DataSource;

    const metrics = {
      recordDistribution: jest.fn(),
    } as unknown as MetricsService;

    let closed = false;
    const client: GraphQueryRunner & { close: () => Promise<void> } = {
      runRead: jest.fn(() =>
        Promise.resolve({
          records: [
            makeRecord({
              idx: neo4j.int(0),
              inGraph: true,
              asOfInvalid: false,
              cycleLength: neo4j.int(3),
              parallelMuleCount: neo4j.int(0),
              dwellTimeMin: neo4j.int(120),
              forwardedAmountMatch: neo4j.int(1),
              receiverOnwardReach7d: neo4j.int(2),
            }),
          ],
        }),
      ) as unknown as GraphQueryRunner['runRead'],
      runWrite: jest.fn(() =>
        Promise.resolve({ records: [] }),
      ) as unknown as GraphQueryRunner['runWrite'],
      close: jest.fn(() => {
        closed = true;
        return Promise.resolve();
      }),
    };

    const connect = jest.fn(() => Promise.resolve(client));
    const service = new GraphFeatureService(neoEnabled, db, metrics, connect);

    const tid = '00000000-0000-4000-8000-000000000001';
    const result = await service.computeOnline(tid, 1_700_000_000_000);

    expect(result.features).toEqual({
      inGraph: true,
      cycleLength: 3,
      parallelMuleCount: 0,
      dwellTimeMin: 120,
      forwardedAmountMatch: 1,
      receiverOnwardReach7d: 2,
    });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('INSERT INTO public.graph_features');
    expect(queries[0].sql).toContain('ON CONFLICT (transfer_id, as_of_ms) DO NOTHING');
    expect(queries[0].params).toEqual([tid, '1700000000000', true, 3, 0, 120, 1, 2]);
    expect(metrics.recordDistribution).toHaveBeenCalledWith(
      GRAPH_FEATURE_LATENCY_METRIC,
      expect.any(Number),
    );

    await service.beforeApplicationShutdown();
    expect(closed).toBe(true);
  });

  it('persists NOT_IN_GRAPH missing defaults when transfer is outside graph', async () => {
    const db = {
      query: jest.fn(() => Promise.resolve([])),
    } as unknown as DataSource;
    const client: GraphQueryRunner = {
      runRead: jest.fn(() =>
        Promise.resolve({
          records: [
            makeRecord({
              idx: neo4j.int(0),
              inGraph: false,
              asOfInvalid: false,
              cycleLength: neo4j.int(0),
              parallelMuleCount: neo4j.int(0),
              dwellTimeMin: neo4j.int(-1),
              forwardedAmountMatch: neo4j.int(0),
              receiverOnwardReach7d: neo4j.int(0),
            }),
          ],
        }),
      ) as unknown as GraphQueryRunner['runRead'],
      runWrite: jest.fn(() =>
        Promise.resolve({ records: [] }),
      ) as unknown as GraphQueryRunner['runWrite'],
    };

    const service = new GraphFeatureService(neoEnabled, db, undefined, () =>
      Promise.resolve(client),
    );
    const tid = '00000000-0000-4000-8000-000000000002';
    const result = await service.computeOnline(tid, 1_700_000_000_000);
    expect(result.features).toEqual(NOT_IN_GRAPH);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('graph_features'), [
      tid,
      '1700000000000',
      false,
      0,
      0,
      -1,
      0,
      0,
    ]);
  });

  it('resets Neo4j client on error and propagates GraphAsOfError without writing to DB', async () => {
    const db = { query: jest.fn(() => Promise.resolve([])) } as unknown as DataSource;
    const close = jest.fn(() => Promise.resolve());
    const client: GraphQueryRunner & { close: () => Promise<void> } = {
      runRead: jest.fn(() =>
        Promise.resolve({
          records: [makeRecord({ idx: neo4j.int(0), inGraph: true, asOfInvalid: true })],
        }),
      ) as unknown as GraphQueryRunner['runRead'],
      runWrite: jest.fn(() =>
        Promise.resolve({ records: [] }),
      ) as unknown as GraphQueryRunner['runWrite'],
      close,
    };

    const connect = jest.fn(() => Promise.resolve(client));
    const service = new GraphFeatureService(neoEnabled, db, undefined, connect);

    await expect(
      service.computeOnline('00000000-0000-4000-8000-000000000003', 1_000),
    ).rejects.toThrow(GraphAsOfError);
    expect(close).toHaveBeenCalledTimes(1);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('computeOnlineBatch short-circuits cleanly on empty input', async () => {
    const db = { query: jest.fn() } as unknown as DataSource;
    const connect = jest.fn();
    const service = new GraphFeatureService(neoEnabled, db, undefined, connect);

    const batch = await service.computeOnlineBatch([]);
    expect(batch).toEqual({ items: [], latencyMs: 0 });
    expect(connect).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });
});
