import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { createPiiCipher } from '../../src/common/pii';
import { sampleSignUp } from '../../src/common/id-card/id-card-sample';
import { DEVELOPMENT_PII_ENCRYPTION_KEY } from '../../src/config/validation.schema';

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
    await request(app.url).get('/v1/identity/me').auth(operator, { type: 'bearer' }).expect(200);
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

  describe('ID number: kept sealed, shown to an operator on request', () => {
    const idReveal = (id: string, token = operator) =>
      request(app.url).get(`/v1/operator/accounts/${id}/id-number`).auth(token, { type: 'bearer' });
    const idReveals = async (accountId: string) =>
      (await q(
        `SELECT actor_user_id, actor_role, outcome, target_type, target_id, metadata
         FROM audit_log WHERE action='pii.id_number.reveal' AND target_id=$1`,
        [accountId],
      )) as Record<string, unknown>[];

    /** A customer who signed up with an ID card QR, with one account made in SQL. */
    const signedUp = async () => {
      const sub = randomUUID();
      const token = await app.issuer.token('customer', { sub });
      const body = sampleSignUp('Lê Văn Số');
      const idNumber = body.idCardQr.split('|')[0];
      const created = await request(app.url)
        .post('/v1/customers/me')
        .auth(token, { type: 'bearer' })
        .send(body)
        .expect(200);
      const accountId = randomUUID();
      await q(
        "INSERT INTO accounts(id,customer_id,type,status) VALUES($1,$2,'CHECKING','ACTIVE')",
        [accountId, created.body.id],
      );
      const [{ userId }] = (await q('SELECT user_id AS "userId" FROM customers WHERE id=$1', [
        created.body.id,
      ])) as { userId: string }[];
      return { token, idNumber, accountId, userId, customerId: created.body.id as string };
    };

    it('PR-04 search shows the last four digits; reveal returns the number and audits it without the number', async () => {
      const target = await signedUp();
      const search = await request(app.url)
        .get('/v1/operator/accounts')
        .query({ q: target.accountId })
        .auth(operator, { type: 'bearer' })
        .expect(200);
      expect(search.body.items[0].idNumberLast4).toBe(target.idNumber.slice(-4));
      expect(JSON.stringify(search.body)).not.toContain(target.idNumber);

      const shown = await idReveal(target.accountId).expect(200);
      expect(shown.headers['cache-control']).toBe('no-store');
      expect(shown.body).toEqual({ accountId: target.accountId, idNumber: target.idNumber });
      expect(await idReveals(target.accountId)).toEqual([
        {
          actor_user_id: operatorId,
          actor_role: 'operator',
          outcome: 'SUCCESS',
          target_type: 'account',
          target_id: target.accountId,
          metadata: {},
        },
      ]);
      for (const table of ['audit_log', 'outbox_events', 'customers']) {
        const rows = (await q(`SELECT row_to_json(t)::text AS json FROM ${table} t`)) as {
          json: string;
        }[];
        expect(rows.filter(row => row.json.includes(target.idNumber))).toEqual([]);
      }
      const own = await request(app.url)
        .get('/v1/customers/me')
        .auth(target.token, { type: 'bearer' })
        .expect(200);
      expect(JSON.stringify(own.body)).not.toContain(target.idNumber);
    });

    it('PR-05 a row sealed before this change, or with nothing sealed, answers null and still reads', async () => {
      const older = await signedUp();
      const clear = {
        dateOfBirth: '1991-07-23',
        permanentAddress: 'Số 9 Phố Thử, Đà Nẵng',
        phoneNumber: '+84987654321',
      };
      const sealed = await createPiiCipher({
        encryptionKey: DEVELOPMENT_PII_ENCRYPTION_KEY,
      }).seal(older.userId, clear);
      await q('UPDATE customers SET pii_dek=$2, pii_data=$3 WHERE id=$1', [
        older.customerId,
        sealed.dek,
        sealed.data,
      ]);
      expect((await idReveal(older.accountId).expect(200)).body).toEqual({
        accountId: older.accountId,
        idNumber: null,
      });
      const own = await request(app.url)
        .get('/v1/customers/me')
        .auth(older.token, { type: 'bearer' })
        .expect(200);
      expect(own.body).toMatchObject(clear);

      const bare = await seedDepositTarget(db.runner);
      expect((await idReveal(bare.accountId).expect(200)).body).toEqual({
        accountId: bare.accountId,
        idNumber: null,
      });
      expect(await idReveals(bare.accountId)).toHaveLength(1);
    });

    it('PR-06 no audit, no number: a failing audit insert answers 500 without it', async () => {
      const target = await signedUp();
      await q(`CREATE FUNCTION pr_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'audit unavailable'; END $$`);
      await q(`CREATE TRIGGER pr_fail_audit BEFORE INSERT ON audit_log
        FOR EACH ROW WHEN (NEW.action = 'pii.id_number.reveal') EXECUTE FUNCTION pr_fail_audit()`);
      try {
        const failed = await idReveal(target.accountId).expect(500);
        expect(JSON.stringify(failed.body)).not.toContain(target.idNumber);
      } finally {
        await q('DROP TRIGGER pr_fail_audit ON audit_log');
        await q('DROP FUNCTION pr_fail_audit()');
      }
    });

    it('PR-07 only an operator; unknown, SYSTEM or malformed ids get 404 or 400 and no audit', async () => {
      const target = await signedUp();
      const auditor = await app.issuer.token('auditor', { sub: randomUUID() });
      await request(app.url).get(`/v1/operator/accounts/${target.accountId}/id-number`).expect(401);
      await idReveal(target.accountId, customer).expect(403);
      await idReveal(target.accountId, auditor).expect(403);
      const [system] = (await q('SELECT id FROM accounts WHERE customer_id IS NULL LIMIT 1')) as {
        id: string;
      }[];
      await idReveal(system.id).expect(404);
      await idReveal(randomUUID()).expect(404);
      await idReveal('not-a-uuid').expect(400);
      expect(await idReveals(target.accountId)).toEqual([]);
      expect(await idReveals(system.id)).toEqual([]);
    });
  });
});
