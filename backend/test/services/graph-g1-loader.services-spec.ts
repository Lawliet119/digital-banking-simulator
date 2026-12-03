import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Neo4jGraphClient } from '../../src/modules/risk/graph/neo4j/neo4j-client';
import {
  clearGraph,
  countGraph,
  loadEdgesCsv,
  reloadFromPostgres,
} from '../../src/modules/risk/graph/neo4j/neo4j-loader';
import { ensureGraphSchema } from '../../src/modules/risk/graph/neo4j/neo4j-schema';
import { startNeo4jContainer, type StartedNeo4j } from '../support/neo4j.container';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { TransferFixture } from '../support/transfer-facts-fixture';

const SAMPLE_EDGES = join(__dirname, '../../../docs/components/risk/graph-sample/edges.csv');
const SYSTEM = '00000000-0000-4000-8000-000000000001';

/**
 * Graph layer G1 on real Neo4j 5 Community + real PostgreSQL 17:
 * - idempotent schema DDL (Account.id unique, SENT.transferId index, SENT.at index)
 * - CSV batch load & idempotent reload (AC #2)
 * - zero PII properties in Neo4j (AC #8)
 * - keyset-paginated reload from `v_graph_edges` matching view counts and case 9 filters (AC #2)
 */
describe('graph layer G1 on real Neo4j + PostgreSQL', () => {
  jest.setTimeout(180_000);

  let neo: StartedNeo4j;
  let db: TempDatabase;
  let client: Neo4jGraphClient;

  beforeAll(async () => {
    [neo, db] = await Promise.all([startNeo4jContainer(), createTempDatabase()]);
    await migrate(db.url);
    client = await Neo4jGraphClient.connect({
      uri: neo.uri,
      user: neo.user,
      password: neo.password,
    });
  });

  afterAll(async () => {
    await client?.close();
    await db?.drop();
    await neo?.stop();
  });

  it('TC-G1-01 schema DDL is idempotent and creates the Account constraint and SENT indexes', async () => {
    await ensureGraphSchema(client);
    await ensureGraphSchema(client);

    const constraints = await client.runRead('SHOW CONSTRAINTS YIELD name RETURN name');
    expect(constraints.records.map(r => String(r.get('name')))).toContain('account_id_unique');

    const indexes = await client.runRead('SHOW INDEXES YIELD name RETURN name');
    const names = indexes.records.map(r => String(r.get('name')));
    expect(names).toContain('sent_transfer_id_idx');
    expect(names).toContain('sent_at_idx');
  });

  it('TC-G1-02 loadEdgesCsv loads all 176 sample edges and a second run produces the exact same counts (AC #2)', async () => {
    await clearGraph(client);
    const first = await loadEdgesCsv(client, SAMPLE_EDGES, { batchSize: 50 });
    expect(first.loaded).toBe(176);
    expect(first.edges).toBe(176);
    expect(first.nodes).toBeGreaterThan(0);

    // Idempotency: loading the same CSV again without clear changes neither node nor edge count.
    const second = await loadEdgesCsv(client, SAMPLE_EDGES, { batchSize: 50, clear: false });
    expect(second.edges).toBe(first.edges);
    expect(second.nodes).toBe(first.nodes);
  });

  it('TC-G1-03 Neo4j holds zero identifying properties: only Account.id and SENT(transferId, amount, at) (AC #8)', async () => {
    const nodeKeys = await client.runRead(
      'MATCH (n) UNWIND keys(n) AS k RETURN DISTINCT k ORDER BY k',
    );
    expect(nodeKeys.records.map(r => String(r.get('k')))).toEqual(['id']);

    const edgeKeys = await client.runRead(
      'MATCH ()-[r]->() UNWIND keys(r) AS k RETURN DISTINCT k ORDER BY k',
    );
    expect(edgeKeys.records.map(r => String(r.get('k')))).toEqual(['amount', 'at', 'transferId']);
  });

  it('TC-G1-04 reloadFromPostgres paginates v_graph_edges by keyset, excludes filtered edges (case 9) and matches counts', async () => {
    const fx = new TransferFixture(db.runner);
    const [a, b, c] = await fx.accounts(3);
    const [{ customer_id: custA }] = (await db.runner.query(
      'SELECT customer_id FROM accounts WHERE id = $1',
      [a],
    )) as { customer_id: string }[];
    const [aSecond] = await fx.accounts(1, { customerId: custA });
    const [fund] = await fx.accounts(1);
    await db.runner.query(
      `INSERT INTO audit_log(actor_user_id,actor_role,action,outcome,target_type,target_id,correlation_id)
       VALUES (NULL,'operator','account.deferred_credit.enable','SUCCESS','account',$1,$2)`,
      [fund, randomUUID()],
    );

    const t1 = await fx.transfer({
      from: a,
      to: b,
      amount: '1000000',
      at: '2026-11-01T00:00:00.000000Z',
    });
    const t2 = await fx.transfer({
      from: b,
      to: c,
      amount: '990000',
      at: '2026-11-01T00:00:00.000000Z', // same millisecond as t1 to exercise tie-break
    });
    const t3 = await fx.transfer({
      from: c,
      to: a,
      amount: '985000',
      at: '2026-11-01T02:00:00.000000Z',
    });
    // Filtered out by v_graph_edges (case 9):
    await fx.transfer({ from: a, to: aSecond, at: '2026-11-01T03:00:00.000000Z' });
    await fx.transfer({ from: SYSTEM, to: b, type: 'DEPOSIT', at: '2026-11-01T03:01:00.000000Z' });
    await fx.transfer({ from: a, to: b, status: 'REJECTED', at: '2026-11-01T03:02:00.000000Z' });
    await fx.transfer({ from: a, to: fund, at: '2026-11-01T03:03:00.000000Z' });

    const pgQuery = <T>(sql: string, params?: unknown[]) =>
      db.runner.query(sql, params) as Promise<T[]>;

    const first = await reloadFromPostgres(client, pgQuery, { batchSize: 2 });
    expect(first).toEqual({ loaded: 3, batches: 2, nodes: 3, edges: 3 });

    const idsRes = await client.runRead(
      'MATCH ()-[r:SENT]->() RETURN r.transferId AS id ORDER BY id',
    );
    expect(idsRes.records.map(r => String(r.get('id')))).toEqual([t1.id, t2.id, t3.id].sort());

    // Reloading again without clearing keeps identical counts.
    const second = await reloadFromPostgres(client, pgQuery, { batchSize: 2, clear: false });
    expect(second.edges).toBe(3);
    expect(await countGraph(client)).toEqual({ nodes: 3, edges: 3 });
  });
});
