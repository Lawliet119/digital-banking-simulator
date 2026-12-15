import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import neo4j, { type QueryResult, type RecordShape } from 'neo4j-driver';
import { EDGES_HEADER, GraphCsvError } from '../graph-batch';
import type { GraphEdge } from '../graph-features';
import type { GraphQueryRunner } from './neo4j-client';
import {
  CLEAR_BATCH_CYPHER,
  COUNT_EDGES_CYPHER,
  COUNT_NODES_CYPHER,
  GraphCountMismatchError,
  MERGE_EDGES_CYPHER,
  PG_COUNT_EDGES_SQL,
  PG_RELOAD_PAGE_SQL,
  clearGraph,
  loadEdgesBatch,
  loadEdgesCsv,
  reloadFromPostgres,
  toMergeRows,
} from './neo4j-loader';
import { ensureGraphSchema, GRAPH_SCHEMA_STATEMENTS } from './neo4j-schema';

const UUID_1 = '10000000-0000-4000-8000-000000000001';
const UUID_2 = '10000000-0000-4000-8000-000000000002';
const UUID_3 = '10000000-0000-4000-8000-000000000003';
const TX_1 = '20000000-0000-4000-8000-000000000001';
const TX_2 = '20000000-0000-4000-8000-000000000002';
const TX_3 = '20000000-0000-4000-8000-000000000003';

interface RecordedCall {
  kind: 'read' | 'write' | 'schema';
  cypher: string;
  params?: Record<string, unknown>;
}

function makeFakeResult<T extends RecordShape = RecordShape>(
  rows: Record<string, unknown>[] = [],
): QueryResult<T> {
  return {
    records: rows.map(row => ({
      get: (key: string) => row[key],
    })),
  } as unknown as QueryResult<T>;
}

class FakeGraphClient implements GraphQueryRunner {
  readonly calls: RecordedCall[] = [];
  nodeCount = 0;
  edgeCount = 0;
  deletedPerClearBatch = 0;

  runSchema(cypher: string): Promise<void> {
    this.calls.push({ kind: 'schema', cypher });
    return Promise.resolve();
  }

  runRead<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>> {
    this.calls.push({ kind: 'read', cypher, params });
    if (cypher === COUNT_NODES_CYPHER) {
      return Promise.resolve(makeFakeResult<T>([{ n: neo4j.int(this.nodeCount) }]));
    }
    if (cypher === COUNT_EDGES_CYPHER) {
      return Promise.resolve(makeFakeResult<T>([{ n: neo4j.int(this.edgeCount) }]));
    }
    return Promise.resolve(makeFakeResult<T>());
  }

  runWrite<T extends RecordShape = RecordShape>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<QueryResult<T>> {
    this.calls.push({ kind: 'write', cypher, params });
    if (cypher === CLEAR_BATCH_CYPHER) {
      const deleted = this.deletedPerClearBatch;
      this.deletedPerClearBatch = 0;
      return Promise.resolve(makeFakeResult<T>([{ deleted: neo4j.int(deleted) }]));
    }
    return Promise.resolve(makeFakeResult<T>());
  }
}

describe('graph layer G1: Neo4j schema and loader', () => {
  it('TC-G1-U01 ensureGraphSchema executes all three idempotent DDL statements in order', async () => {
    const client = new FakeGraphClient();
    await ensureGraphSchema(client);
    expect(client.calls.map(c => c.cypher)).toEqual([...GRAPH_SCHEMA_STATEMENTS]);
    expect(client.calls.every(c => c.kind === 'schema')).toBe(true);
    for (const ddl of GRAPH_SCHEMA_STATEMENTS) {
      expect(ddl).toContain('IF NOT EXISTS');
    }
  });

  it('ensureGraphSchema drops an orphaned backing index and retries CREATE CONSTRAINT once', async () => {
    const seen: string[] = [];
    let failedOnce = false;
    await ensureGraphSchema({
      runSchema: (cypher: string) => {
        seen.push(cypher);
        if (!failedOnce && cypher.startsWith('CREATE CONSTRAINT account_id_unique')) {
          failedOnce = true;
          return Promise.reject(
            Object.assign(new Error('index exists'), {
              code: 'Neo.ClientError.Schema.IndexWithNameAlreadyExists',
            }),
          );
        }
        return Promise.resolve();
      },
    });
    expect(seen).toEqual([
      GRAPH_SCHEMA_STATEMENTS[0],
      'DROP INDEX account_id_unique IF EXISTS',
      GRAPH_SCHEMA_STATEMENTS[0],
      GRAPH_SCHEMA_STATEMENTS[1],
      GRAPH_SCHEMA_STATEMENTS[2],
    ]);
  });

  it('TC-G1-U02 toMergeRows preserves exact 64-bit integer amounts above 2^53 and omits PII', () => {
    const hugeAmount = 9_007_199_254_740_993n; // 2^53 + 1
    const edges: GraphEdge[] = [
      { transferId: TX_1, from: UUID_1, to: UUID_2, amount: hugeAmount, atMs: 1_760_000_000_123 },
    ];
    const [row] = toMergeRows(edges);
    expect(Object.keys(row).sort()).toEqual(['amount', 'at', 'from', 'to', 'transferId']);
    expect(neo4j.isInt(row.amount)).toBe(true);
    expect(row.amount.toBigInt()).toBe(hugeAmount);
    expect(neo4j.isInt(row.at)).toBe(true);
    expect(row.at.toNumber()).toBe(1_760_000_000_123);
  });

  it('TC-G1-U03 loadEdgesBatch chunks edges into UNWIND MERGE batches', async () => {
    const client = new FakeGraphClient();
    const edges: GraphEdge[] = [
      { transferId: TX_1, from: UUID_1, to: UUID_2, amount: 1000n, atMs: 100 },
      { transferId: TX_2, from: UUID_2, to: UUID_3, amount: 2000n, atMs: 200 },
      { transferId: TX_3, from: UUID_3, to: UUID_1, amount: 3000n, atMs: 300 },
    ];
    const res = await loadEdgesBatch(client, edges, 2);
    expect(res).toEqual({ loaded: 3, batches: 2 });
    expect(client.calls).toHaveLength(2);
    expect(client.calls[0].cypher).toBe(MERGE_EDGES_CYPHER);
    expect((client.calls[0].params?.rows as unknown[]).length).toBe(2);
    expect((client.calls[1].params?.rows as unknown[]).length).toBe(1);
  });

  it('TC-G1-U04 reloadFromPostgres uses keyset pagination (never OFFSET) and verifies count', async () => {
    const client = new FakeGraphClient();
    client.nodeCount = 3;
    client.edgeCount = 3;

    const seenParams: unknown[][] = [];
    const pgQuery = <T>(sql: string, params: unknown[] = []): Promise<T[]> => {
      if (sql === PG_RELOAD_PAGE_SQL) {
        seenParams.push(params);
        if (seenParams.length === 1) {
          return Promise.resolve([
            {
              transfer_id: TX_1,
              from_account: UUID_1,
              to_account: UUID_2,
              amount: '500000',
              at_ms: '1000',
            },
            {
              transfer_id: TX_2,
              from_account: UUID_2,
              to_account: UUID_3,
              amount: '495000',
              at_ms: '1000',
            },
          ] as T[]);
        }
        return Promise.resolve([
          {
            transfer_id: TX_3,
            from_account: UUID_3,
            to_account: UUID_1,
            amount: '490000',
            at_ms: '2000',
          },
        ] as T[]);
      }
      if (sql === PG_COUNT_EDGES_SQL) return Promise.resolve([{ total: '3' }] as T[]);
      return Promise.reject(new Error(`Unexpected SQL: ${sql}`));
    };

    expect(PG_RELOAD_PAGE_SQL).not.toMatch(/\bOFFSET\b/i);
    const report = await reloadFromPostgres(client, pgQuery, { batchSize: 2 });
    expect(report).toEqual({ loaded: 3, batches: 2, nodes: 3, edges: 3 });
    expect(seenParams).toEqual([
      [null, null, 2],
      ['1000', TX_2, 2],
    ]);
  });

  it('TC-G1-U05 reloadFromPostgres throws GraphCountMismatchError if Neo4j edge count disagrees', async () => {
    const client = new FakeGraphClient();
    client.nodeCount = 2;
    client.edgeCount = 1; // mismatch with expected 2

    const pgQuery = <T>(sql: string): Promise<T[]> => {
      if (sql === PG_RELOAD_PAGE_SQL) {
        return Promise.resolve([
          {
            transfer_id: TX_1,
            from_account: UUID_1,
            to_account: UUID_2,
            amount: '100',
            at_ms: '10',
          },
        ] as T[]);
      }
      if (sql === PG_COUNT_EDGES_SQL) return Promise.resolve([{ total: '2' }] as T[]);
      return Promise.reject(new Error(`Unexpected SQL: ${sql}`));
    };

    await expect(reloadFromPostgres(client, pgQuery, { batchSize: 10 })).rejects.toThrow(
      GraphCountMismatchError,
    );
  });

  it('TC-G1-U06 loadEdgesCsv streams edges in batches and rejects malformed rows with line number only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'graph-g1-csv-'));
    try {
      const good = join(dir, 'good.csv');
      writeFileSync(
        good,
        [
          EDGES_HEADER,
          `${TX_1},${UUID_1},${UUID_2},500000,1000`,
          `${TX_2},${UUID_2},${UUID_3},495000,2000`,
        ].join('\n') + '\n',
      );
      const client = new FakeGraphClient();
      client.nodeCount = 3;
      client.edgeCount = 2;
      const report = await loadEdgesCsv(client, good, { batchSize: 1 });
      expect(report).toEqual({ loaded: 2, batches: 2, nodes: 3, edges: 2 });

      const bad = join(dir, 'bad.csv');
      writeFileSync(
        bad,
        [EDGES_HEADER, `${TX_1},${UUID_1},${UUID_1},500000,1000`].join('\n') + '\n',
      );
      await expect(loadEdgesCsv(client, bad)).rejects.toThrow(GraphCsvError);
      await expect(loadEdgesCsv(client, bad)).rejects.toThrow(/line 2/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('TC-G1-U07 clearGraph loops until a batch deletes fewer than batchSize nodes', async () => {
    const client = new FakeGraphClient();
    client.deletedPerClearBatch = 2;
    const removed = await clearGraph(client, 2);
    expect(removed).toBe(2);
    expect(client.calls.filter(c => c.cypher === CLEAR_BATCH_CYPHER)).toHaveLength(2);
  });
});
