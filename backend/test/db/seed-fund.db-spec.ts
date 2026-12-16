import { runFundSeed, SEED_DONORS } from '../../src/scripts/seed-fund';
import { startDepositApp } from '../support/deposit-app';
import { registerMaker } from '../support/counter-deposit';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

/**
 * ADR-17 sample fund of the local seed: one donation account, four donors with one donation each,
 * messages and one hidden name; a second run sends nothing (the balances say it already happened).
 */
describe('seed-fund.ts: the local sample fund (ADR-17)', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  const query = async <T>(sql: string, args: unknown[] = []) =>
    (await db.runner.query(sql, args)) as T[];

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { workflow: true });
    await registerMaker((sql, args) => db.runner.query(sql, args), 'demo-operator');
  }, 120000);
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  const seed = () =>
    runFundSeed({ baseUrl: app.url, mint: (role, sub) => app.issuer.token(role, { sub }) });

  it('creates the fund and the donations once, and a re-run skips every step', async () => {
    const first = await seed();
    expect(first.donations.map(d => d.skipped)).toEqual([false, false, false, false]);
    const [fund] = await query<{ deferred_credit: boolean; name: string }>(
      `SELECT a.deferred_credit, c.full_name AS name FROM accounts a
       JOIN customers c ON c.id = a.customer_id WHERE a.id = $1`,
      [first.fundAccountId],
    );
    expect(fund).toEqual({ deferred_credit: true, name: 'Quỹ Từ thiện Mẫu' });
    const total = SEED_DONORS.reduce((sum, d) => sum + BigInt(d.donation), 0n);
    const [pending] = await query<{ n: number; sum: string }>(
      'SELECT count(*)::int AS n, sum(amount)::text AS sum FROM pending_credits WHERE account_id=$1',
      [first.fundAccountId],
    );
    expect(pending).toEqual({ n: 4, sum: total.toString() });
    const notes = await query<{ message: string | null; show_name: boolean }>(
      'SELECT message, show_name FROM donation_notes ORDER BY created_at',
    );
    expect(notes).toEqual([
      { message: 'Ủng hộ đồng bào vùng lũ', show_name: true },
      { message: 'Mong mọi người bình an', show_name: false },
      { message: 'Góp một chút', show_name: true },
    ]);

    const second = await seed();
    expect(second.fundAccountId).toBe(first.fundAccountId);
    expect(second.donations.map(d => d.skipped)).toEqual([true, true, true, true]);
    const [again] = await query<{ n: number }>(
      "SELECT count(*)::int AS n FROM transfers WHERE type = 'TRANSFER'",
    );
    expect(again.n).toBe(4);
  });
});
