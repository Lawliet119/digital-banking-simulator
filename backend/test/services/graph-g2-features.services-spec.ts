import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseQueriesCsv } from '../../src/modules/risk/graph/graph-batch';
import { GraphAsOfError, NOT_IN_GRAPH } from '../../src/modules/risk/graph/graph-features';
import { Neo4jGraphClient } from '../../src/modules/risk/graph/neo4j/neo4j-client';
import {
  computeGraphFeaturesOne,
  runNeo4jBatchCsv,
} from '../../src/modules/risk/graph/neo4j/neo4j-features';
import {
  clearGraph,
  loadEdgesBatch,
  loadEdgesCsv,
} from '../../src/modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../../src/modules/risk/graph/neo4j/neo4j-schema';
import { startNeo4jContainer, type StartedNeo4j } from '../support/neo4j.container';

const SAMPLE_DIR = join(__dirname, '../../../docs/components/risk/graph-sample');
const SAMPLE_EDGES = join(SAMPLE_DIR, 'edges.csv');
const SAMPLE_QUERIES = join(SAMPLE_DIR, 'queries.csv');
const SAMPLE_EXPECTED = join(SAMPLE_DIR, 'expected.csv');

/**
 * Graph layer G2 on real Neo4j 5.26 Community:
 * - Acceptance Criterion #1: all 5 Cypher features match `expected.csv` 100% across all 15 cases + noise
 * - Acceptance Criterion #4: batch mode is byte-for-byte deterministic
 * - Case 8 (out of graph) -> `NOT_IN_GRAPH`; `as_of < t` -> `GraphAsOfError`
 * - Exact 64-bit integer 1% check above 2^53
 */
describe('graph layer G2: 5 Cypher features on real Neo4j', () => {
  jest.setTimeout(180_000);

  let neo: StartedNeo4j;
  let client: Neo4jGraphClient;

  beforeAll(async () => {
    neo = await startNeo4jContainer();
    client = await Neo4jGraphClient.connect({
      uri: neo.uri,
      user: neo.user,
      password: neo.password,
    });
    await ensureGraphSchema(client);
    await clearGraph(client);
    await loadEdgesCsv(client, SAMPLE_EDGES, { batchSize: 100 });
  });

  afterAll(async () => {
    await client?.close();
    await neo?.stop();
  });

  it('TC-G2-01 Cypher batch matches docs/components/risk/graph-sample/expected.csv 100% byte-for-byte (AC #1)', async () => {
    const queries = parseQueriesCsv(readFileSync(SAMPLE_QUERIES, 'utf8'));
    const expected = readFileSync(SAMPLE_EXPECTED, 'utf8').replace(/\r\n/g, '\n');

    const actual = await runNeo4jBatchCsv(client, queries, 5);
    expect(actual).toBe(expected);
  });

  it('TC-G2-02 running batch twice produces the exact same SHA-256 bytes (AC #4)', async () => {
    const queries = parseQueriesCsv(readFileSync(SAMPLE_QUERIES, 'utf8'));
    const first = await runNeo4jBatchCsv(client, queries, 7);
    const second = await runNeo4jBatchCsv(client, queries, 3);
    const sha = (text: string) => createHash('sha256').update(text).digest('hex');
    expect(sha(first)).toBe(sha(second));
  });

  it('TC-G2-03 out-of-graph transfer returns NOT_IN_GRAPH and as_of < t throws GraphAsOfError', async () => {
    const missing = await computeGraphFeaturesOne(client, randomUUID(), 1_767_225_600_000);
    expect(missing).toEqual(NOT_IN_GRAPH);

    const [firstQuery] = parseQueriesCsv(readFileSync(SAMPLE_QUERIES, 'utf8'));
    await expect(computeGraphFeaturesOne(client, firstQuery.transferId, 0)).rejects.toThrow(
      GraphAsOfError,
    );
  });

  it('TC-G2-04 exact integer 1% check holds for amounts above 2^53', async () => {
    const a = randomUUID();
    const b = randomUUID();
    const c = randomUUID();
    const d = randomUUID();
    const txBase = randomUUID();
    const txExact1Pct = randomUUID();
    const txBase2 = randomUUID();
    const txOver1Pct = randomUUID();
    const t0 = 1_800_000_000_000;
    const huge = 10_000_000_000_000_000n; // 10^16 > 2^53

    await loadEdgesBatch(client, [
      { transferId: txBase, from: a, to: b, amount: huge, atMs: t0 },
      { transferId: txExact1Pct, from: b, to: c, amount: huge - huge / 100n, atMs: t0 + 60_000 },
      { transferId: txBase2, from: c, to: d, amount: huge, atMs: t0 + 120_000 },
      {
        transferId: txOver1Pct,
        from: d,
        to: a,
        amount: huge - huge / 100n - 1n,
        atMs: t0 + 180_000,
      },
    ]);

    const exact = await computeGraphFeaturesOne(client, txBase, t0 + 86_400_000);
    expect(exact.forwardedAmountMatch).toBe(1);
    expect(exact.dwellTimeMin).toBe(1);

    const over = await computeGraphFeaturesOne(client, txBase2, t0 + 86_400_000);
    expect(over.forwardedAmountMatch).toBe(0);
    expect(over.dwellTimeMin).toBe(1);
  });
});
