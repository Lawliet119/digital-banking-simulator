import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import neo4j, { type QueryResult, type RecordShape } from 'neo4j-driver';
import { FEATURES_HEADER, GraphCsvError, QUERIES_HEADER } from '../graph-batch';
import { GraphAsOfError, NOT_IN_GRAPH } from '../graph-features';
import type { GraphQueryRunner } from './neo4j-client';
import {
  NEO4J_FEATURES_BATCH_CYPHER,
  computeGraphFeaturesBatch,
  computeGraphFeaturesOne,
  runNeo4jBatchCsv,
  runNeo4jBatchFiles,
} from './neo4j-features';

const TX_1 = '20000000-0000-4000-8000-000000000001';
const TX_2 = '20000000-0000-4000-8000-000000000002';

function makeResult(rows: Record<string, unknown>[]): QueryResult<RecordShape> {
  return {
    records: rows.map(row => ({ get: (key: string) => row[key] })),
  } as unknown as QueryResult<RecordShape>;
}

class StubFeatureRunner implements GraphQueryRunner {
  readonly calls: { cypher: string; params?: Record<string, unknown> }[] = [];
  constructor(
    private readonly handler: (params?: Record<string, unknown>) => Record<string, unknown>[],
  ) {}

  runRead<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>> {
    this.calls.push({ cypher, params });
    return Promise.resolve(makeResult(this.handler(params)) as QueryResult<T>);
  }

  runWrite<T extends RecordShape = RecordShape>(): Promise<QueryResult<T>> {
    return Promise.reject(new Error('Features computation must be read-only'));
  }
}

describe('graph layer G2: Neo4j feature queries and batch runner', () => {
  it('TC-G2-U01 maps Neo4j records to GraphFeatures and preserves exact query order across batches', async () => {
    const runner = new StubFeatureRunner(params => {
      const queries = params?.queries as {
        idx: ReturnType<typeof neo4j.int>;
        transferId: string;
      }[];
      return queries.map(q =>
        q.transferId === TX_1
          ? {
              idx: q.idx,
              inGraph: true,
              asOfInvalid: false,
              cycleLength: neo4j.int(3),
              parallelMuleCount: neo4j.int(0),
              dwellTimeMin: neo4j.int(120),
              forwardedAmountMatch: neo4j.int(1),
              receiverOnwardReach7d: neo4j.int(2),
            }
          : {
              idx: q.idx,
              inGraph: false,
              asOfInvalid: false,
              cycleLength: neo4j.int(0),
              parallelMuleCount: neo4j.int(0),
              dwellTimeMin: neo4j.int(-1),
              forwardedAmountMatch: neo4j.int(0),
              receiverOnwardReach7d: neo4j.int(0),
            },
      );
    });

    const csv = await runNeo4jBatchCsv(
      runner,
      [
        { transferId: TX_1, asOfMs: 100_000 },
        { transferId: TX_2, asOfMs: 200_000 },
      ],
      1,
    );
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[0].cypher).toBe(NEO4J_FEATURES_BATCH_CYPHER);
    expect(csv).toBe(
      [FEATURES_HEADER, `${TX_1},100000,1,3,0,120,1,2`, `${TX_2},200000,0,0,0,-1,0,0`].join('\n') +
        '\n',
    );
  });

  it('TC-G2-U02 throws GraphAsOfError when Neo4j flags as_of < transfer timestamp or when asOfMs is negative', async () => {
    const runner = new StubFeatureRunner(() => [
      {
        idx: neo4j.int(0),
        inGraph: true,
        asOfInvalid: true,
        cycleLength: neo4j.int(0),
        parallelMuleCount: neo4j.int(0),
        dwellTimeMin: neo4j.int(-1),
        forwardedAmountMatch: neo4j.int(0),
        receiverOnwardReach7d: neo4j.int(0),
      },
    ]);

    await expect(computeGraphFeaturesOne(runner, TX_1, 50)).rejects.toThrow(GraphAsOfError);
    await expect(
      computeGraphFeaturesBatch(runner, [{ transferId: TX_1, asOfMs: -1 }]),
    ).rejects.toThrow(GraphAsOfError);
  });

  it('TC-G2-U03 returns NOT_IN_GRAPH for a transfer outside the graph', async () => {
    const runner = new StubFeatureRunner(() => [
      {
        idx: neo4j.int(0),
        inGraph: false,
        asOfInvalid: false,
        cycleLength: neo4j.int(0),
        parallelMuleCount: neo4j.int(0),
        dwellTimeMin: neo4j.int(-1),
        forwardedAmountMatch: neo4j.int(0),
        receiverOnwardReach7d: neo4j.int(0),
      },
    ]);
    expect(await computeGraphFeaturesOne(runner, TX_2, 1000)).toEqual(NOT_IN_GRAPH);
  });

  it('TC-G2-U04 runNeo4jBatchFiles streams queries.csv -> features.csv and validates input lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-g2-batch-'));
    try {
      const qPath = join(dir, 'queries.csv');
      const outPath = join(dir, 'features.csv');
      writeFileSync(qPath, [QUERIES_HEADER, `${TX_1},1000`, `${TX_2},2000`].join('\n') + '\n');

      const runner = new StubFeatureRunner(params => {
        const queries = params?.queries as { idx: ReturnType<typeof neo4j.int> }[];
        return queries.map(q => ({
          idx: q.idx,
          inGraph: true,
          asOfInvalid: false,
          cycleLength: neo4j.int(0),
          parallelMuleCount: neo4j.int(5),
          dwellTimeMin: neo4j.int(420),
          forwardedAmountMatch: neo4j.int(1),
          receiverOnwardReach7d: neo4j.int(1),
        }));
      });

      const stats = await runNeo4jBatchFiles(runner, qPath, outPath, 1);
      expect(stats).toEqual({ rows: 2, batches: 2 });
      expect(readFileSync(outPath, 'utf8')).toBe(
        [FEATURES_HEADER, `${TX_1},1000,1,0,5,420,1,1`, `${TX_2},2000,1,0,5,420,1,1`].join('\n') +
          '\n',
      );

      const badPath = join(dir, 'bad.csv');
      writeFileSync(badPath, [QUERIES_HEADER, 'not-a-uuid,1000'].join('\n') + '\n');
      await expect(runNeo4jBatchFiles(runner, badPath, outPath)).rejects.toThrow(GraphCsvError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
