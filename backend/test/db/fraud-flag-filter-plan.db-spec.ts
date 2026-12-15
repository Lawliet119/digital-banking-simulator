import { buildListSql, FraudQueryPipe } from '@modules/risk/fraud-http.query';
import { TransferFixture } from '../support/transfer-facts-fixture';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

/**
 * The page query of the flag queue with each filter, on a database with many transfers and a
 * fraction of them flagged: the plan must never read `transfers` end to end (it is the big table;
 * `fraud_flags` is the small one and drives the query), and the unfiltered call keeps using the
 * open-queue index. The SQL is the one of the service (`buildListSql`), not a copy.
 */
const TRANSFERS = 200_000;
const ACCOUNTS = 2_000;
const PROJECTION = 'f.transfer_id';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}
const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)];

describe('TC-FLAGFILTER-20 plans of the filtered flag queue (real PostgreSQL)', () => {
  let db: TempDatabase;
  const q = (sql: string, args: unknown[] = []): Promise<Record<string, unknown>[]> =>
    db.runner.query(sql, args) as Promise<Record<string, unknown>[]>;
  const pipe = new FraudQueryPipe();

  async function plan(raw: Record<string, unknown>): Promise<PlanNode[]> {
    const { sql, parameters } = buildListSql(pipe.transform(raw), PROJECTION);
    const rows = await q(`EXPLAIN (FORMAT JSON) ${sql}`, parameters);
    const root = (rows[0]['QUERY PLAN'] as { Plan: PlanNode }[])[0].Plan;
    return flatten(root);
  }
  const seqScans = (nodes: PlanNode[]) =>
    nodes.filter(n => n['Node Type'] === 'Seq Scan').map(n => n['Relation Name']);

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    const fixture = new TransferFixture(db.runner);
    const [seed] = await fixture.accounts(2);
    const [, other] = await fixture.accounts(2);
    await fixture.transfer({ from: seed, to: other, at: '2026-11-01T00:00:00Z' });
    // Many accounts, each of its own customer, with names to search.
    await q(
      `WITH u AS (
         INSERT INTO users(id, cognito_sub)
         SELECT gen_random_uuid(), gen_random_uuid() FROM generate_series(1, $1::int) RETURNING id),
       c AS (
         INSERT INTO customers(user_id, full_name)
         SELECT id, 'Khách ' || row_number() OVER () FROM u RETURNING id)
       INSERT INTO accounts(customer_id, type) SELECT id, 'CHECKING' FROM c`,
      [ACCOUNTS],
    );
    await q(
      `WITH ids AS (SELECT array_agg(id ORDER BY id) AS a FROM accounts WHERE type = 'CHECKING')
       INSERT INTO transfers(type,from_account_id,to_account_id,amount,status,reject_reason,initiated_by,correlation_id,created_at)
       SELECT 'TRANSFER', ids.a[1 + (g * 31) % $2], ids.a[1 + (g * 17 + 5) % $2],
              1000 + (g * 7919) % 50000000, 'COMPLETED', NULL,
              (SELECT initiated_by FROM transfers LIMIT 1), gen_random_uuid(),
              timestamptz '2026-11-01' + g * interval '20 seconds'
         FROM ids, generate_series(1, $1::int) g`,
      [TRANSFERS, ACCOUNTS],
    );
    // Flag one transfer in a hundred, rules only, in one statement so the commit-time invariants agree.
    await q(
      `WITH picked AS (
         SELECT id, created_at FROM transfers WHERE hashtext(id::text) % 100 = 0 AND from_account_id <> to_account_id),
       d AS (INSERT INTO risk_decisions(transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
             SELECT id, gen_random_uuid(), 1, 55, '{}'::jsonb FROM picked RETURNING transfer_id),
       f AS (INSERT INTO fraud_flags(transfer_id, score, risk_level, rule_set_version, created_at)
             SELECT id, 55, 'MEDIUM', 1, created_at FROM picked RETURNING 1),
       h AS (INSERT INTO fraud_rule_hits(transfer_id, rule_id, weight, explanation)
             SELECT id, 'R1', 55, 'x' FROM picked RETURNING 1)
       SELECT (SELECT count(*) FROM d) + (SELECT count(*) FROM f) + (SELECT count(*) FROM h)`,
    );
    await q('VACUUM ANALYZE');
  }, 300_000);
  afterAll(async () => {
    await db?.drop();
  });

  /**
   * `min_amount`/`max_amount` alone is the one filter with no index to use (there is none on
   * `transfers.amount`, and the table of the money path gets none for a screen filter): the planner
   * may then read `transfers` in parallel instead of doing one primary-key lookup per flag. That
   * is allowed here, but it must still be fast; every other filter must not scan `transfers`.
   */
  const cases: [string, Record<string, unknown>, boolean][] = [
    ['no filter', {}, false],
    ['day range', { from: '2026-11-05', to: '2026-11-06' }, false],
    ['source', { source: 'DELAYED_ML_V2' }, false],
    ['amount range alone', { min_amount: '1000', max_amount: '2000' }, true],
    ['amount range and day', { min_amount: '1000', from: '2026-11-05', to: '2026-11-06' }, false],
    ['q account number (12 digits)', { q: '100000000006' }, false],
    ['q part of number', { q: '0007' }, false],
    ['q name', { q: 'khach 17' }, false],
    ['q name and day', { q: 'khach 17', from: '2026-11-05', to: '2026-11-30' }, false],
  ];

  it.each(cases)('%s: plan and time', async (name, raw, mayScan) => {
    const nodes = await plan(raw);
    console.log(
      `PLAN ${name}: ${nodes.map(n => n['Node Type'] + (n['Relation Name'] ? ' ' + n['Relation Name'] : '')).join(' > ')}`,
    );
    if (!mayScan) expect(seqScans(nodes)).not.toContain('transfers');
    const { sql, parameters } = buildListSql(pipe.transform(raw), PROJECTION);
    const started = Date.now();
    await q(sql, parameters);
    const ms = Date.now() - started;
    console.log(`TIME ${name}: ${ms} ms`);
    expect(ms).toBeLessThan(2000);
  });

  it('no filter still uses the open-queue index', async () => {
    const nodes = await plan({});
    expect(nodes.map(n => n['Index Name'])).toContain('fraud_flags_open_queue_idx');
  });
});
