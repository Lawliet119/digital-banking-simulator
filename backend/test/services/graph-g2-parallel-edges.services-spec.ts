import { randomUUID } from 'node:crypto';
import { GraphIndex, type GraphEdge } from '../../src/modules/risk/graph/graph-features';
import { Neo4jGraphClient } from '../../src/modules/risk/graph/neo4j/neo4j-client';
import { computeGraphFeaturesBatch } from '../../src/modules/risk/graph/neo4j/neo4j-features';
import { clearGraph, loadEdgesBatch } from '../../src/modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../../src/modules/risk/graph/neo4j/neo4j-schema';
import { startNeo4jContainer, type StartedNeo4j } from '../support/neo4j.container';

const HOUR = 3_600_000;

/** Deterministic pseudo-random numbers, so a failure can be reproduced from the seed in the test name. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => (state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/**
 * BL-458 / 7.5: the parallel-mule query was rewritten to expand the edges out of each intermediary ONCE, not once
 * per `S -> M` edge. The sample of `docs/components/risk/graph-sample` has only one row with a non-zero
 * `parallel_mule_count`, so this test compares the Cypher with the in-memory reference (`GraphIndex`, the
 * definition the model was trained on) on graphs full of PARALLEL edges and of edges with the SAME millisecond,
 * where an `any(...)` over several edges could differ from the old one-row-per-edge form.
 */
describe('graph layer G2: parallel edges, Cypher equals the reference (BL-458)', () => {
  jest.setTimeout(240_000);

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
  });

  afterAll(async () => {
    await client?.close();
    await neo?.stop();
  });

  function randomEdges(seed: number, accounts: number, count: number): GraphEdge[] {
    const rnd = lcg(seed);
    const t0 = Date.UTC(2026, 11, 1);
    const edges: GraphEdge[] = [];
    for (let i = 0; i < count; i += 1) {
      const from = Math.floor(rnd() * accounts);
      let to = Math.floor(rnd() * accounts);
      if (to === from) to = (to + 1) % accounts;
      // Few distinct times on purpose: many edges share a millisecond, and many pairs have several edges.
      const at = t0 + Math.floor(rnd() * 60) * 20 * 60_000;
      edges.push({
        transferId: randomUUID(),
        from: `acct-${from}`,
        to: `acct-${to}`,
        amount: BigInt(1_000 + Math.floor(rnd() * 5) * 500),
        atMs: at,
      });
    }
    return edges;
  }

  it.each([
    ['TC-458-20 seed 1, 12 accounts, 90 edges (parallel pairs)', 1, 12, 90],
    ['TC-458-21 seed 2, 6 accounts, 40 edges (dense pairs)', 2, 6, 40],
    ['TC-458-22 seed 3, 40 accounts, 150 edges (sparse)', 3, 40, 150],
  ])('%s', async (_name, seed, accounts, count) => {
    const edges = randomEdges(seed, accounts, count);
    await clearGraph(client);
    await loadEdgesBatch(client, edges, 200);
    const reference = new GraphIndex(edges);

    const queries = edges.flatMap(edge => [
      { transferId: edge.transferId, asOfMs: edge.atMs + 24 * HOUR },
      { transferId: edge.transferId, asOfMs: edge.atMs + 168 * HOUR },
    ]);
    const actual = await computeGraphFeaturesBatch(client, queries, 20);
    expect(actual).toHaveLength(queries.length);

    let withMules = 0;
    queries.forEach((query, index) => {
      const expected = reference.features(query.transferId, query.asOfMs);
      expect(actual[index]).toEqual(expected);
      if (expected.parallelMuleCount > 0) withMules += 1;
    });
    // The graph really exercises the changed query: otherwise equality proves nothing.
    expect(withMules).toBeGreaterThan(3);
  });
});
