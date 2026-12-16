import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ErrorCode } from '@common/errors/error-code.enum';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';

/**
 * Maker-checker (four eyes) through real JWT/HTTP/PostgreSQL: the unlock of an account locked for an
 * investigation code waits for a second operator, the maker can never decide their own request, and a
 * decided request never changes. Counter deposits have their own four eyes: the `counter-deposit`
 * workflow (see workflow-engine.db-spec.ts).
 */
describe('Maker-checker for investigation unlocks', () => {
  let db: TempDatabase, app: Awaited<ReturnType<typeof startDepositApp>>;
  let maker: string, checker: string, checkerId: string;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const decide = (id: string, verb: 'approve' | 'reject', token = checker) =>
    request(app.url).post(`/v1/operator/approvals/${id}/${verb}`).auth(token, { type: 'bearer' });
  const lock = (accountId: string, reason: string) =>
    request(app.url)
      .post(`/v1/operator/accounts/${accountId}/lock`)
      .auth(maker, { type: 'bearer' })
      .send({ reason })
      .expect(200);
  const unlock = (accountId: string, token = maker) =>
    request(app.url)
      .post(`/v1/operator/accounts/${accountId}/unlock`)
      .auth(token, { type: 'bearer' })
      .send({ reason: 'Khách đã xác minh tại quầy' });
  const userIdOf = async (sub: string) =>
    ((await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[])[0].id;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { fourEyesUnlock: true });
    const makerSub = randomUUID(),
      checkerSub = randomUUID();
    maker = await app.issuer.token('operator', { sub: makerSub });
    checker = await app.issuer.token('operator', { sub: checkerSub });
    // The first authenticated request creates each operator's users row.
    for (const token of [maker, checker]) {
      await request(app.url)
        .get('/v1/operator/approvals')
        .auth(token, { type: 'bearer' })
        .expect(200);
    }
    checkerId = await userIdOf(checkerSub);
  });
  afterEach(async () => {
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('W3-01 the old deposit route is gone', async () => {
    const target = await seedDepositTarget(db.runner);
    const before = await q('SELECT count(*)::int AS n FROM transfers');
    await request(app.url)
      .post('/v1/operator/deposits')
      .auth(maker, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ toAccountId: target.accountId, amount: '1000' })
      .expect(404);
    expect(await q('SELECT count(*)::int AS n FROM transfers')).toEqual(before);
  });

  it('W3-02 a historical DEPOSIT request is neither listed nor decidable', async () => {
    const target = await seedDepositTarget(db.runner);
    const [filed] = (await q(
      `INSERT INTO approval_requests (kind, account_id, amount, maker_user_id)
       SELECT 'DEPOSIT', $1::uuid, 150000000, id FROM users WHERE id <> $2::uuid LIMIT 1
       RETURNING id`,
      [target.accountId, checkerId],
    )) as { id: string }[];
    const listed = await request(app.url)
      .get('/v1/operator/approvals')
      .auth(checker, { type: 'bearer' })
      .expect(200);
    expect((listed.body.items as { id: string }[]).map(item => item.id)).not.toContain(filed.id);
    for (const verb of ['approve', 'reject'] as const) await decide(filed.id, verb).expect(404);
    expect(
      await q('SELECT status, checker_user_id, transfer_id FROM approval_requests WHERE id=$1', [
        filed.id,
      ]),
    ).toEqual([{ status: 'PENDING', checker_user_id: null, transfer_id: null }]);
  });

  it('MC-03 the maker cannot approve or reject their own request; the database refuses it too', async () => {
    const target = await seedDepositTarget(db.runner);
    await lock(target.accountId, 'CONFIRMED_FRAUD');
    const filed = await unlock(target.accountId).expect(202);
    for (const verb of ['approve', 'reject'] as const) {
      const self = await decide(filed.body.approvalId, verb, maker).expect(422);
      expect(self.body.errorCode).toBe(ErrorCode.APPROVAL_SELF_DECISION);
    }
    // Even a direct UPDATE cannot make the maker the checker.
    await expect(
      q(
        "UPDATE approval_requests SET status='APPROVED', checker_user_id=maker_user_id, decided_at=now() WHERE id=$1",
        [filed.body.approvalId],
      ),
    ).rejects.toMatchObject({ constraint: 'approval_requests_four_eyes' });
    const rejected = await decide(filed.body.approvalId, 'reject').expect(200);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', transferId: null });
  });

  it('MC-04 two checkers approving at once decide the request once', async () => {
    const target = await seedDepositTarget(db.runner);
    const third = await app.issuer.token('operator', { sub: randomUUID() });
    await request(app.url)
      .get('/v1/operator/approvals')
      .auth(third, { type: 'bearer' })
      .expect(200);
    await lock(target.accountId, 'CONFIRMED_FRAUD');
    const filed = await unlock(target.accountId).expect(202);
    const answers = await Promise.all([
      decide(filed.body.approvalId, 'approve', checker),
      decide(filed.body.approvalId, 'approve', third),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(answers.find(a => a.status === 409)?.body.errorCode).toBe(
      ErrorCode.APPROVAL_ALREADY_DECIDED,
    );
    expect(
      await q(
        "SELECT count(*)::int AS n FROM audit_log WHERE action='account.unlock' AND target_id=$1",
        [target.accountId],
      ),
    ).toEqual([{ n: 1 }]);
  });

  it('MC-05 a decided request never changes again, even through SQL', async () => {
    const target = await seedDepositTarget(db.runner);
    await lock(target.accountId, 'CONFIRMED_FRAUD');
    const filed = await unlock(target.accountId).expect(202);
    await decide(filed.body.approvalId, 'reject').expect(200);
    await expect(
      q("UPDATE approval_requests SET status='APPROVED' WHERE id=$1", [filed.body.approvalId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      q('DELETE FROM approval_requests WHERE id=$1', [filed.body.approvalId]),
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('MC-06 an investigation lock is lifted only by a second operator; other locks unlock at once', async () => {
    const fraud = await seedDepositTarget(db.runner);
    await lock(fraud.accountId, 'CONFIRMED_FRAUD');
    const filed = await unlock(fraud.accountId).expect(202);
    expect(filed.body).toEqual({ status: 'PENDING_APPROVAL', approvalId: expect.any(String) });
    // Asking again returns the same pending request.
    expect((await unlock(fraud.accountId).expect(202)).body).toEqual(filed.body);
    expect(await q('SELECT status FROM accounts WHERE id=$1', [fraud.accountId])).toEqual([
      { status: 'LOCKED' },
    ]);
    const self = await decide(filed.body.approvalId, 'approve', maker).expect(422);
    expect(self.body.errorCode).toBe(ErrorCode.APPROVAL_SELF_DECISION);
    await decide(filed.body.approvalId, 'approve').expect(200);
    expect(
      await q('SELECT status, lock_reason FROM accounts WHERE id=$1', [fraud.accountId]),
    ).toEqual([{ status: 'ACTIVE', lock_reason: null }]);
    expect(
      await q(
        "SELECT actor_user_id FROM audit_log WHERE action='account.unlock' AND target_id=$1",
        [fraud.accountId],
      ),
    ).toEqual([{ actor_user_id: checkerId }]);

    const asked = await seedDepositTarget(db.runner);
    await lock(asked.accountId, 'CUSTOMER_REQUEST');
    const direct = await unlock(asked.accountId).expect(200);
    expect(direct.body.status).toBe('ACTIVE');
  });

  it('MC-07 a rejected unlock leaves the account locked', async () => {
    const held = await seedDepositTarget(db.runner);
    await lock(held.accountId, 'COMPLIANCE_HOLD');
    const filed = await unlock(held.accountId).expect(202);
    await decide(filed.body.approvalId, 'reject').expect(200);
    expect(await q('SELECT status FROM accounts WHERE id=$1', [held.accountId])).toEqual([
      { status: 'LOCKED' },
    ]);
  });
});
