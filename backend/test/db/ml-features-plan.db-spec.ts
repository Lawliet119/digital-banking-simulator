import { DataSource } from 'typeorm';
import { TransferFacts, mlFactQueries } from '@modules/risk/features/transfer-facts';
import { TransferFixture } from '../support/transfer-facts-fixture';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

/**
 * ML M2: the SQL behind the fifteen ML features, on real PostgreSQL and a busy account.
 *
 * It proves two things. First, the windows mean what the plan says, with counts worked out by hand
 * from the way the rows are laid out (rows every 180 ms, so the number inside a window is exact).
 * Second, the statements are cheap the way DBS-173 made `accountFacts` cheap: no sequential scan of
 * `transfers`, and the window scans read only what the index carries (no heap fetch after VACUUM).
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OCC = Date.parse('2026-10-19T03:15:42.123Z');
const iso = (ms: number): string => new Date(ms).toISOString();

interface PlanNode {
  'Node Type': string;
  'Heap Fetches'?: number;
  'Relation Name'?: string;
  Plans?: PlanNode[];
}
const flatten = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(flatten)];

describe('ML feature statements (real PostgreSQL, plan §4.1 and M2)', () => {
  let db: TempDatabase;
  let source: DataSource;
  let facts: TransferFacts;
  let fixture: TransferFixture;
  const q = (sql: string, args: unknown[] = []): Promise<Record<string, unknown>[]> =>
    db.runner.query(sql, args) as Promise<Record<string, unknown>[]>;

  const HOT_ROWS = 40_000;
  let senders: string[];
  let hot: string;
  let sink: string;
  let recv: string;
  let currentId: string;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    source = await new DataSource({ type: 'postgres', url: db.url }).initialize();
    facts = new TransferFacts(source);
    fixture = new TransferFixture(db.runner);

    senders = await fixture.accounts(300);
    [hot, sink, recv] = await fixture.accounts(3);
    const [other] = await fixture.accounts(1);
    // The transfer being scored, 1 ms before OCC, so that its event time is OCC - 1.
    currentId = (await fixture.transfer({ from: hot, to: sink, at: iso(OCC - 1), amount: '5000' }))
      .id;
    const insert = `INSERT INTO transfers(type,from_account_id,to_account_id,amount,status,reject_reason,initiated_by,correlation_id,created_at)`;
    const initiator = `(SELECT initiated_by FROM transfers LIMIT 1)`;
    // The hot account sends HOT_ROWS transfers to one sink, one every 180 ms before OCC.
    await q(
      `${insert}
       SELECT 'TRANSFER', $1::uuid, $2::uuid,
              CASE WHEN g % 3 = 0 THEN 1000 ELSE 1000 + (g * 7919) % 5000000 END,
              'COMPLETED', NULL, ${initiator}, gen_random_uuid(),
              $3::timestamptz - (g * interval '180 milliseconds')
       FROM generate_series(1, $4::int) g`,
      [hot, sink, iso(OCC), HOT_ROWS],
    );
    // 300 senders pay the receiving account 100 times each, every 10 minutes (about 16 hours back).
    await q(
      `${insert}
       SELECT 'TRANSFER', s.id, $2::uuid, 1000 + g, 'COMPLETED', NULL, ${initiator},
              gen_random_uuid(), $3::timestamptz - (g * interval '10 minutes')
       FROM unnest($1::uuid[]) AS s(id), generate_series(1, 100) AS g`,
      [senders, recv, iso(OCC)],
    );
    // 30 senders pay the hot account 100 times each, every 7 minutes: its money in, 6,151,500 in all.
    await q(
      `${insert}
       SELECT 'TRANSFER', s.id, $2::uuid, 2000 + g, 'COMPLETED', NULL, ${initiator},
              gen_random_uuid(), $3::timestamptz - (g * interval '7 minutes')
       FROM unnest($1::uuid[]) AS s(id), generate_series(1, 100) AS g`,
      [senders.slice(0, 30), hot, iso(OCC)],
    );
    // Old bulk, so the recent windows are a small part of the table and an index is worth using.
    await q(
      `${insert}
       SELECT 'TRANSFER', s.id, $2::uuid, 1000 + g, 'COMPLETED', NULL, ${initiator},
              gen_random_uuid(), $3::timestamptz - interval '3 days' - (g * interval '1 second')
       FROM unnest($1::uuid[]) AS s(id), generate_series(1, 340) AS g`,
      [senders, other, iso(OCC)],
    );
    await q('VACUUM (ANALYZE) transfers');
  }, 300_000);

  afterAll(async () => {
    await source?.destroy();
    await db?.drop();
  });

  const explain = async (sql: string, params: unknown[]): Promise<PlanNode[]> => {
    const rows = (await q(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${sql}`, params)) as {
      'QUERY PLAN': { Plan: PlanNode }[];
    }[];
    return flatten(rows[0]['QUERY PLAN'][0].Plan);
  };
  const types = (nodes: PlanNode[]): string[] => nodes.map(n => n['Node Type']);
  const heapFetches = (nodes: PlanNode[]): number =>
    nodes
      .filter(n => n['Node Type'] === 'Index Only Scan')
      .reduce((total, n) => total + (n['Heap Fetches'] ?? 0), 0);

  it('TC-ML2-90 sender statement: the windows hold exactly the rows laid out by hand', async () => {
    // Event time OCC - 1 ms. The window of 1 minute is (t - 60 s, t]; rows are at t - 179 ms - 180 ms * k,
    // so 333 of them fit (333 * 180 = 59,940 ms back, 334 * 180 = 60,120 is out) plus the transfer itself.
    const sender = await facts.mlSender(hot, sink, currentId, OCC - 1);
    expect(sender.currentVisible).toBe(true);
    expect(sender.count1m).toBe(333 + 1);
    // One hour: 20,000 rows at 180 ms (the last one lands exactly on the 1 h edge, 1 ms inside
    // the window `created_at >= t - 1 h + 1 ms` because t itself is OCC - 1), plus the transfer.
    expect(sender.count1h).toBe(20_000 + 1);
    expect(sender.recipients1h).toBe(1);
    expect(sender.recipients24h).toBe(1);
    expect(sender.toIn1h).toBe(true);
    expect(sender.toIn24h).toBe(true);
    expect(sender.firstTime).toBe(false);
    // The previous transfer is the row 180 ms earlier than OCC (g = 1: 1000 + 7919), not by microseconds.
    expect(sender.previous).toEqual({ atMs: OCC - 180, amount: 8919n });
  }, 120_000);

  it('TC-ML2-91 sender statement: an unknown transfer id is not visible, and the first contact is found', async () => {
    const unknown = '00000000-0000-4000-8000-00000000000a';
    const first = await facts.mlSender(hot, recv, unknown, OCC);
    expect(first.currentVisible).toBe(false);
    expect(first.firstTime).toBe(true); // the hot account never paid `recv`
    expect(first.toIn1h).toBe(false);
    expect(first.toIn24h).toBe(false);
    const repeat = await facts.mlSender(hot, sink, unknown, OCC);
    expect(repeat.currentVisible).toBe(false);
    expect(repeat.firstTime).toBe(false);
    expect(repeat.toIn24h).toBe(true);
  }, 120_000);

  it('TC-ML2-92 money in, senders into a recipient and the fund flag read what was laid out', async () => {
    expect(await facts.mlInflow(hot, OCC)).toBe(6_151_500n);
    expect(await facts.mlInflow(sink, OCC)).toBe(
      BigInt(
        (
          (await q(
            `SELECT sum(amount)::text AS total FROM transfers
             WHERE to_account_id = $1 AND status = 'COMPLETED' AND type = 'TRANSFER'
               AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
            [sink, iso(OCC - DAY + 1), iso(OCC + 1)],
          )) as { total: string }[]
        )[0].total,
      ),
    );
    expect(await facts.mlSenders(senders[0], recv, OCC)).toEqual({ senders: 300, senderIn: true });
    expect(await facts.mlSenders(hot, recv, OCC)).toEqual({ senders: 300, senderIn: false });
    expect(await facts.isDeferredCredit(recv)).toBe(false);
    await q('UPDATE accounts SET deferred_credit = true WHERE id = $1', [recv]);
    expect(await facts.isDeferredCredit(recv)).toBe(true);
    await q('UPDATE accounts SET deferred_credit = false WHERE id = $1', [recv]);
    expect(await facts.isDeferredCredit('00000000-0000-4000-8000-00000000000b')).toBe(false);
  }, 120_000);

  it('TC-ML2-93 sender statement on a busy account: no sequential scan and no heap fetch on the index-only scans', async () => {
    const { sql, params } = mlFactQueries(hot, sink, currentId, OCC - 1).sender;
    const nodes = await explain(sql, params);
    expect(types(nodes)).not.toContain('Seq Scan');
    expect(types(nodes)).toContain('Index Only Scan');
    expect(heapFetches(nodes)).toBe(0);
  }, 120_000);

  it('TC-ML2-94 money-in statement: no sequential scan, read from the index alone', async () => {
    const { sql, params } = mlFactQueries(hot, sink, currentId, OCC).inflow;
    const nodes = await explain(sql, params);
    expect(types(nodes)).not.toContain('Seq Scan');
    expect(heapFetches(nodes)).toBe(0);
  }, 120_000);

  it('TC-ML2-95 senders-into-recipient statement: no sequential scan', async () => {
    const { sql, params } = mlFactQueries(senders[0], recv, currentId, OCC).senders;
    const nodes = await explain(sql, params);
    expect(types(nodes)).not.toContain('Seq Scan');
  }, 120_000);

  it('TC-ML2-96 the fund check reads one account row and never touches transfers', async () => {
    const { sql, params } = mlFactQueries(hot, recv, currentId, OCC).deferred;
    const nodes = await explain(sql, params);
    // The accounts table is small here, so the planner may scan it; what matters is that the
    // transfers table, the big one, is not read at all.
    const relations = nodes.map(n => n['Relation Name']).filter(Boolean);
    expect(relations).toEqual(['accounts']);
  }, 120_000);

  it('TC-ML2-97 a transfer of the same hot account is probed by primary key, whether or not it exists', async () => {
    for (const id of [currentId, '00000000-0000-4000-8000-000000000009']) {
      const { sql, params } = mlFactQueries(hot, sink, id, OCC - 1).sender;
      const nodes = await explain(sql, params);
      const probes = nodes.filter(n => n['Node Type'].startsWith('Index'));
      expect(JSON.stringify(probes)).toMatch(/transfers_pkey/);
    }
  }, 120_000);
});
