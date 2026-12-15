import { randomUUID } from 'node:crypto';
import { DataSource, type QueryRunner } from 'typeorm';
import { INSERT_GRAPH_ALERT_SQL } from '@modules/risk/graph/graph-sync.consumer';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';

/**
 * BL-457 on real PostgreSQL: `graph_alerts` deduplicates on two unique keys filled by a trigger, and
 * graph-sync inserts with `ON CONFLICT DO NOTHING` instead of a table-wide advisory lock. Under the load
 * test of 2026-12-04 the lock made consumers wait past `lock_timeout` (55P03); here two writers of the
 * same alert end with one row and no error.
 */
describe('graph_alerts keys (BL-457): one alert per transfers, one per accounts and day, no table lock', () => {
  let db: TempDatabase;
  const count = async (): Promise<number> =>
    Number(
      ((await db.runner.query('SELECT count(*)::int AS n FROM graph_alerts')) as { n: number }[])[0]
        .n,
    );
  const insert = (pattern: string, accounts: string[], transferIds: string[]) =>
    db.runner.query(INSERT_GRAPH_ALERT_SQL, [
      pattern,
      accounts,
      transferIds,
      40,
    ]) as Promise<unknown>;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrateThrough(db.url, 'AddRuleSetMarkModel1795000035000');
    // A row written before the keys exist: it must never block a new alert.
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    legacy = { accounts: [a, b, c], transferIds: [randomUUID(), randomUUID()] };
    await db.runner.query(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score) VALUES ('PASS_THROUGH', $1::uuid[], $2::uuid[], 40)`,
      [legacy.accounts, legacy.transferIds],
    );
    // Up to the keys only: TC-457-07 undoes the LAST migration, which must stay this one.
    await migrateThrough(db.url, 'GraphAlertKeys1795000036000');
  });
  afterAll(async () => {
    await db?.drop();
  });

  let legacy: { accounts: string[]; transferIds: string[] };

  /** Two more connections to the temp database, for writers in concurrent transactions. */
  const withTwoWriters = async (
    body: (first: QueryRunner, second: QueryRunner) => Promise<void>,
  ): Promise<void> => {
    const source = new DataSource({ type: 'postgres', url: db.url, poolSize: 2 });
    await source.initialize();
    const first = source.createQueryRunner();
    const second = source.createQueryRunner();
    try {
      await first.connect();
      await second.connect();
      await body(first, second);
    } finally {
      await first.release();
      await second.release();
      await source.destroy();
    }
  };

  it('TC-457-01 rows written before the migration keep NULL keys and do not block the same alert', async () => {
    const [row] = (await db.runner.query(
      'SELECT transfer_ids_key, accounts_key, window_day FROM graph_alerts',
    )) as { transfer_ids_key: Buffer | null; accounts_key: Buffer | null; window_day: unknown }[];
    expect(row).toEqual({ transfer_ids_key: null, accounts_key: null, window_day: null });

    await insert('PASS_THROUGH', legacy.accounts, legacy.transferIds);
    expect(await count()).toBe(2);
  });

  it('TC-457-02 the same transfers in another order, or with a repeat, are the same alert', async () => {
    const accounts = [randomUUID(), randomUUID(), randomUUID()];
    const [t1, t2] = [randomUUID(), randomUUID()];
    const before = await count();
    await insert('PASS_THROUGH', accounts, [t1, t2]);
    await insert('PASS_THROUGH', [...accounts].reverse(), [t2, t1, t2]);
    expect(await count()).toBe(before + 1);
    // Another pattern over the same transfers is another alert.
    await insert('LAYERING_CYCLE', accounts, [t1, t2]);
    expect(await count()).toBe(before + 2);
  });

  it('TC-457-03 the same accounts in the same pattern raise one alert per UTC day, not one per transfer', async () => {
    const accounts = [randomUUID(), randomUUID(), randomUUID()];
    const before = await count();
    for (let i = 0; i < 5; i += 1) {
      await insert('LAYERING_CYCLE', accounts, [randomUUID(), randomUUID(), randomUUID()]);
    }
    expect(await count()).toBe(before + 1);

    // The next day is a new window.
    await db.runner.query(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score, detected_at)
       VALUES ('LAYERING_CYCLE', $1::uuid[], $2::uuid[], 70, clock_timestamp() + interval '1 day')
       ON CONFLICT DO NOTHING`,
      [accounts, [randomUUID(), randomUUID(), randomUUID()]],
    );
    expect(await count()).toBe(before + 2);
  });

  it('TC-457-04 the trigger computes the keys: a writer cannot supply its own', async () => {
    const accounts = [randomUUID(), randomUUID()];
    const transferIds = [randomUUID()];
    const [row] = (await db.runner.query(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score, transfer_ids_key, accounts_key, window_day)
       VALUES ('PASS_THROUGH', $1::uuid[], $2::uuid[], 40, '\\x00', '\\x00', DATE '2000-01-01')
       RETURNING encode(transfer_ids_key, 'hex') AS tk, encode(accounts_key, 'hex') AS ak,
                 window_day = (detected_at AT TIME ZONE 'UTC')::date AS same_day`,
      [accounts, transferIds],
    )) as { tk: string; ak: string; same_day: boolean }[];
    expect(row.tk).toHaveLength(64);
    expect(row.ak).toHaveLength(64);
    expect(row.same_day).toBe(true);
  });

  it('TC-457-05 two writers of the same alert in open transactions: one row, no lock timeout', async () => {
    const accounts = [randomUUID(), randomUUID(), randomUUID()];
    const transferIds = [randomUUID(), randomUUID()];
    const before = await count();
    await withTwoWriters(async (first, second) => {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await second.query("SET LOCAL lock_timeout = '2s'");
      await first.query(INSERT_GRAPH_ALERT_SQL, ['SMURF_GATHER', accounts, transferIds, 70]);
      // The second writer waits only for the first transaction, then finds the row and does nothing.
      const pending = second.query(
        INSERT_GRAPH_ALERT_SQL,
        ['SMURF_GATHER', accounts, transferIds, 70],
        true,
      ) as Promise<{ affected?: number }>;
      await new Promise(resolve => setTimeout(resolve, 200));
      await first.query('COMMIT');
      expect((await pending).affected).toBe(0);
      await second.query('COMMIT');
    });
    expect(await count()).toBe(before + 1);
  });

  it('TC-457-06 writers of different alerts do not wait for each other', async () => {
    await withTwoWriters(async (first, second) => {
      await first.query('BEGIN');
      await second.query('BEGIN');
      await second.query("SET LOCAL lock_timeout = '1s'");
      await first.query(INSERT_GRAPH_ALERT_SQL, [
        'PASS_THROUGH',
        [randomUUID(), randomUUID(), randomUUID()],
        [randomUUID(), randomUUID()],
        40,
      ]);
      const result = (await second.query(
        INSERT_GRAPH_ALERT_SQL,
        [
          'PASS_THROUGH',
          [randomUUID(), randomUUID(), randomUUID()],
          [randomUUID(), randomUUID()],
          40,
        ],
        true,
      )) as { affected?: number };
      expect(result.affected).toBe(1);
      await first.query('COMMIT');
      await second.query('COMMIT');
    });
  });

  it('TC-457-07 the table stays append-only and down removes the keys', async () => {
    await expect(db.runner.query('UPDATE graph_alerts SET score = score')).rejects.toMatchObject({
      code: '42501',
    });
    await migrate(db.url, 'undoLast');
    const [{ n }] = (await db.runner.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_name = 'graph_alerts' AND column_name IN ('transfer_ids_key','accounts_key','window_day')`,
    )) as { n: number }[];
    expect(n).toBe(0);
    await migrateThrough(db.url, 'GraphAlertKeys1795000036000');
  });
});
