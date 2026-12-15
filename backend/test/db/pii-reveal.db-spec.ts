import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';

/** P3: staff screens show a masked name; the full name comes only from the audited reveal. */
describe('Operator PII reveal', () => {
  let db: TempDatabase, app: Awaited<ReturnType<typeof startDepositApp>>;
  let operator: string, customer: string, operatorId: string;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const reveal = (id: string, token = operator) =>
    request(app.url).get(`/v1/operator/accounts/${id}/owner-name`).auth(token, { type: 'bearer' });

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url);
    const sub = randomUUID();
    operator = await app.issuer.token('operator', { sub });
    customer = await app.issuer.token('customer', { sub: randomUUID() });
    await request(app.url)
      .get('/v1/operator/approvals')
      .auth(operator, { type: 'bearer' })
      .expect(200);
    operatorId = (
      (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[]
    )[0].id;
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('PR-01 search shows the masked name; reveal returns the full name and audits who looked at whose account', async () => {
    const target = await seedDepositTarget(db.runner);
    const search = await request(app.url)
      .get('/v1/operator/accounts')
      .query({ q: target.accountId })
      .auth(operator, { type: 'bearer' })
      .expect(200);
    expect(search.body.items[0].ownerName).toBe('Nguyễn ••• Anh');
    expect(JSON.stringify(search.body)).not.toContain('Minh');

    const shown = await reveal(target.accountId).expect(200);
    expect(shown.headers['cache-control']).toBe('no-store');
    expect(shown.body).toEqual({ accountId: target.accountId, ownerName: 'Nguyễn Minh Anh' });
    const rows = (await q(
      `SELECT actor_user_id, actor_role, outcome, target_type, target_id, metadata
       FROM audit_log WHERE action='pii.reveal'`,
    )) as Record<string, unknown>[];
    expect(rows).toEqual([
      {
        actor_user_id: operatorId,
        actor_role: 'operator',
        outcome: 'SUCCESS',
        target_type: 'account',
        target_id: target.accountId,
        metadata: {},
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain('Minh');
  });

  it('PR-02 no audit, no name: a failing audit insert answers 500 without the name', async () => {
    const target = await seedDepositTarget(db.runner);
    await q(`CREATE FUNCTION pr_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`);
    await q(`CREATE TRIGGER pr_fail_audit BEFORE INSERT ON audit_log
      FOR EACH ROW WHEN (NEW.action = 'pii.reveal') EXECUTE FUNCTION pr_fail_audit()`);
    try {
      const failed = await reveal(target.accountId).expect(500);
      expect(JSON.stringify(failed.body)).not.toMatch(/Minh|Nguyễn|audit unavailable/);
    } finally {
      await q('DROP TRIGGER pr_fail_audit ON audit_log');
      await q('DROP FUNCTION pr_fail_audit()');
    }
  });

  it('PR-03 only an operator may reveal; an unknown or malformed id is 404 or 400 and writes no audit', async () => {
    const target = await seedDepositTarget(db.runner);
    await request(app.url).get(`/v1/operator/accounts/${target.accountId}/owner-name`).expect(401);
    await reveal(target.accountId, customer).expect(403);
    const [{ n: before }] = (await q(
      "SELECT count(*)::int AS n FROM audit_log WHERE action='pii.reveal'",
    )) as { n: number }[];
    await reveal(randomUUID()).expect(404);
    await reveal('not-a-uuid').expect(400);
    const [{ n: after }] = (await q(
      "SELECT count(*)::int AS n FROM audit_log WHERE action='pii.reveal'",
    )) as { n: number }[];
    expect(after).toBe(before);
  });
});
