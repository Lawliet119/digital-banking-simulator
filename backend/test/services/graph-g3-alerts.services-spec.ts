import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { detectGraphAlertsFromEdges } from '../../src/modules/risk/graph/graph-alerts';
import { parseEdgesCsv, parseQueriesCsv } from '../../src/modules/risk/graph/graph-batch';
import { account, sampleEdges } from '../../src/modules/risk/graph/graph-sample';
import {
  detectNeo4jAlerts,
  detectNeo4jAlertsForTransfer,
} from '../../src/modules/risk/graph/neo4j/neo4j-alerts';
import { Neo4jGraphClient } from '../../src/modules/risk/graph/neo4j/neo4j-client';
import { computeGraphFeaturesBatch } from '../../src/modules/risk/graph/neo4j/neo4j-features';
import { clearGraph, loadEdgesCsv } from '../../src/modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../../src/modules/risk/graph/neo4j/neo4j-schema';
import { startNeo4jContainer, type StartedNeo4j } from '../support/neo4j.container';

const SAMPLE_DIR = join(__dirname, '../../../docs/components/risk/graph-sample');
const SAMPLE_EDGES = join(SAMPLE_DIR, 'edges.csv');
const SAMPLE_QUERIES = join(SAMPLE_DIR, 'queries.csv');

/**
 * Graph layer G3 on real Neo4j 5.26 Community:
 * - Acceptance Criterion #3: 0 alerts on HN_FAMILY_LOOP (case 2) and 150 noise edges;
 *   exact 1 LAYERING_CYCLE (case 1), 1 SMURF_GATHER (case 3), 1 PASS_THROUGH (case 4)
 * - Parity between Neo4j Cypher alert detector and in-memory reference detector
 * - Incremental single-transfer alert detection (ready for G4 graph-sync)
 */
describe('graph layer G3: conservative alerts and benchmark on real Neo4j', () => {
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

  it('TC-G3-01 Neo4j full-graph alert scan matches reference 100% and fires 0 alerts on HN_FAMILY_LOOP and noise (AC #3)', async () => {
    const refAlerts = detectGraphAlertsFromEdges(parseEdgesCsv(readFileSync(SAMPLE_EDGES, 'utf8')));
    const neoAlerts = await detectNeo4jAlerts(client);

    expect(neoAlerts.map(a => ({ pattern: a.pattern, score: a.score }))).toEqual([
      { pattern: 'LAYERING_CYCLE', score: 80 },
      { pattern: 'SMURF_GATHER', score: 70 },
      { pattern: 'PASS_THROUGH', score: 40 },
    ]);
    expect(neoAlerts.map(a => [...a.transferIds].sort())).toEqual(
      refAlerts.map(a => [...a.transferIds].sort()),
    );
    expect(neoAlerts.map(a => [...a.accounts].sort())).toEqual(
      refAlerts.map(a => [...a.accounts].sort()),
    );

    for (const alert of neoAlerts) {
      expect(alert.accounts).not.toContain(account('P'));
      expect(alert.accounts).not.toContain(account('Q'));
    }
  });

  it('TC-G3-02 incremental alert detection around closing edges fires exact alerts and 0 on HN_FAMILY_LOOP', async () => {
    const t03 = sampleEdges[2].transferId; // C -> A closing case 1 cycle
    const f2 = sampleEdges[4].transferId; // Q -> P HN_FAMILY_LOOP
    const d5 = sampleEdges[14].transferId; // M5 -> D 5th mule gather in case 3
    const u2 = sampleEdges[16].transferId; // V -> W pass-through in case 4

    const cycleAlerts = await detectNeo4jAlertsForTransfer(client, t03);
    expect(cycleAlerts.map(a => a.pattern)).toEqual(['LAYERING_CYCLE']);
    expect(cycleAlerts[0].score).toBe(80);

    const smurfAlerts = await detectNeo4jAlertsForTransfer(client, d5);
    expect(smurfAlerts.map(a => a.pattern)).toEqual(['SMURF_GATHER']);
    expect(smurfAlerts[0].score).toBe(70);

    const passAlerts = await detectNeo4jAlertsForTransfer(client, u2);
    expect(passAlerts.map(a => a.pattern)).toEqual(['PASS_THROUGH']);
    expect(passAlerts[0].score).toBe(40);

    const familyAlerts = await detectNeo4jAlertsForTransfer(client, f2);
    expect(familyAlerts).toEqual([]);
  });

  it('TC-G3-03 batch feature computation on Neo4j completes cleanly and measures throughput', async () => {
    const queries = parseQueriesCsv(readFileSync(SAMPLE_QUERIES, 'utf8'));
    const start = performance.now();
    const res = await computeGraphFeaturesBatch(client, queries, 20);
    const elapsedMs = performance.now() - start;
    expect(res).toHaveLength(queries.length);
    expect(elapsedMs).toBeGreaterThan(0);
  });
});
