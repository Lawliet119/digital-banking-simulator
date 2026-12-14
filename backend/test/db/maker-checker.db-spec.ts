import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ErrorCode } from '@common/errors/error-code.enum';
import { parsePositiveMoney } from '@common/money';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';

/**
 * Maker-checker (four eyes) and the counter deposit cap, through real JWT/HTTP/PostgreSQL:
 * - a deposit above DEPOSIT_LIMIT_PER_TX is refused, above DEPOSIT_APPROVAL_THRESHOLD it waits for a
 *   second operator and posts only when approved;
 * - the unlock of an account locked for an investigation code waits for a second operator;
 * - the maker can never decide their own request, in the service (422) and in the database (CHECK);
 * - a request is decided once, even when two checkers approve at the same time.
 */
describe('Maker-checker for large deposits and investigation unlocks', () => {
  let db: TempDatabase, app: Awaited<ReturnType<typeof startDepositApp>>;
  let maker: string, checker: string, makerId: string, checkerId: string;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const deposit = (toAccountId: string, amount: string, token = maker, key = randomUUID()) =>
    request(app.url)
      .post('/v1/operator/deposits')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({ toAccountId, amount });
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
  const balance = async (id: string) =>
    ((await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [id])) as { b: string }[])[0]
      .b;
  const userIdOf = async (sub: string) =>
    ((await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[])[0].id;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, {
      deposit: {
        perTx: parsePositiveMoney('2000000000'),
        approvalThreshold: parsePositiveMoney('100000000'),
      },
      fourEyesUnlock: true,
    });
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
    makerId = await userIdOf(makerSub);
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

  it('MC-01 a deposit at the threshold posts at once; above the cap it is refused with nothing stored but the audit', async () => {
    const target = await seedDepositTarget(db.runner);
    await deposit(target.accountId, '100000000').expect(201);
    expect(await balance(target.accountId)).toBe('100000000');

    const before = await q('SELECT count(*)::int AS n FROM transfers');
    const refused = await deposit(target.accountId, '2000000001').expect(422);
    expect(refused.body.errorCode).toBe(ErrorCode.DEPOSIT_LIMIT_EXCEEDED);
    expect(await q('SELECT count(*)::int AS n FROM transfers')).toEqual(before);
    expect(
      await q(
        "SELECT outcome, metadata FROM audit_log WHERE action='deposit' AND correlation_id=$1",
        [refused.headers['x-correlation-id']],
      ),
    ).toEqual([
      {
        outcome: 'DENIED',
        metadata: { id: target.accountId, reason: ErrorCode.DEPOSIT_LIMIT_EXCEEDED },
      },
    ]);
  });

  it('MC-02 above the threshold the deposit waits (202), a retry returns the same request, the checker posts it', async () => {
    const target = await seedDepositTarget(db.runner);
    const key = randomUUID();
    const filed = await deposit(target.accountId, '150000000', maker, key).expect(202);
    expect(filed.body).toEqual({ status: 'PENDING_APPROVAL', approvalId: expect.any(String) });
    // Retry with the same key: same request, still one row, no money.
    const again = await deposit(target.accountId, '150000000', maker, key).expect(202);
    expect(again.body).toEqual(filed.body);
    expect(
      await q('SELECT count(*)::int AS n FROM approval_requests WHERE account_id=$1', [
        target.accountId,
      ]),
    ).toEqual([{ n: 1 }]);
    expect(await balance(target.accountId)).toBe('0');

    const list = await request(app.url)
      .get('/v1/operator/approvals')
      .auth(maker, { type: 'bearer' })
      .expect(200);
    expect(list.body.items).toContainEqual(
      expect.objectContaining({
        id: filed.body.approvalId,
        kind: 'DEPOSIT',
        status: 'PENDING',
        amount: '150000000',
        mine: true,
      }),
    );

    const approved = await decide(filed.body.approvalId, 'approve').expect(200);
    expect(approved.body).toEqual({
      approvalId: filed.body.approvalId,
      status: 'APPROVED',
      transferId: expect.any(String),
      rejectReason: null,
    });
    expect(await balance(target.accountId)).toBe('150000000');
    const [transfer] = await q(
      'SELECT initiated_by, status, amount::text FROM transfers WHERE id=$1',
      [approved.body.transferId],
    );
    expect(transfer).toEqual({ initiated_by: checkerId, status: 'COMPLETED', amount: '150000000' });
    expect(
      await q(
        'SELECT status, maker_user_id, checker_user_id, transfer_id FROM approval_requests WHERE id=$1',
        [filed.body.approvalId],
      ),
    ).toEqual([
      {
        status: 'APPROVED',
        maker_user_id: makerId,
        checker_user_id: checkerId,
        transfer_id: approved.body.transferId,
      },
    ]);
    // Who asked and who agreed are two audit rows on the same request.
    expect(
      await q(
        "SELECT actor_user_id, action FROM audit_log WHERE target_type='approval_request' AND target_id=$1 ORDER BY id",
        [filed.body.approvalId],
      ),
    ).toEqual([
      { actor_user_id: makerId, action: 'approval.request' },
      { actor_user_id: checkerId, action: 'approval.approve' },
    ]);
    // A decided request is decided once.
    const second = await decide(filed.body.approvalId, 'approve').expect(409);
    expect(second.body.errorCode).toBe(ErrorCode.APPROVAL_ALREADY_DECIDED);
    expect(await balance(target.accountId)).toBe('150000000');
  });

  it('MC-03 the maker cannot approve or reject their own request; the database refuses it too', async () => {
    const target = await seedDepositTarget(db.runner);
    const filed = await deposit(target.accountId, '500000000').expect(202);
    for (const verb of ['approve', 'reject'] as const) {
      const self = await decide(filed.body.approvalId, verb, maker).expect(422);
      expect(self.body.errorCode).toBe(ErrorCode.APPROVAL_SELF_DECISION);
    }
    expect(await balance(target.accountId)).toBe('0');
    // Even a direct UPDATE cannot make the maker the checker.
    await expect(
      q(
        "UPDATE approval_requests SET status='APPROVED', checker_user_id=maker_user_id, decided_at=now() WHERE id=$1",
        [filed.body.approvalId],
      ),
    ).rejects.toMatchObject({ constraint: 'approval_requests_four_eyes' });
    const rejected = await decide(filed.body.approvalId, 'reject').expect(200);
    expect(rejected.body).toMatchObject({ status: 'REJECTED', transferId: null });
    expect(await balance(target.accountId)).toBe('0');
  });

  it('MC-04 two checkers approving at once post the deposit once', async () => {
    const target = await seedDepositTarget(db.runner);
    const third = await app.issuer.token('operator', { sub: randomUUID() });
    await request(app.url)
      .get('/v1/operator/approvals')
      .auth(third, { type: 'bearer' })
      .expect(200);
    const filed = await deposit(target.accountId, '300000000').expect(202);
    const answers = await Promise.all([
      decide(filed.body.approvalId, 'approve', checker),
      decide(filed.body.approvalId, 'approve', third),
    ]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    expect(await balance(target.accountId)).toBe('300000000');
    expect(
      await q(
        "SELECT count(*)::int AS n FROM transfers WHERE to_account_id=$1 AND type='DEPOSIT'",
        [target.accountId],
      ),
    ).toEqual([{ n: 1 }]);
  });

  it('MC-05 a decided request never changes again, even through SQL', async () => {
    const target = await seedDepositTarget(db.runner);
    const filed = await deposit(target.accountId, '120000000').expect(202);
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

  it('MC-07 a rejected unlock leaves the account locked; an approved deposit to a locked account is stored REJECTED', async () => {
    const held = await seedDepositTarget(db.runner);
    await lock(held.accountId, 'COMPLIANCE_HOLD');
    const filed = await unlock(held.accountId).expect(202);
    await decide(filed.body.approvalId, 'reject').expect(200);
    expect(await q('SELECT status FROM accounts WHERE id=$1', [held.accountId])).toEqual([
      { status: 'LOCKED' },
    ]);

    const target = await seedDepositTarget(db.runner);
    const pending = await deposit(target.accountId, '200000000').expect(202);
    await lock(target.accountId, 'CUSTOMER_REQUEST');
    const approved = await decide(pending.body.approvalId, 'approve').expect(200);
    expect(approved.body).toMatchObject({
      status: 'APPROVED',
      rejectReason: ErrorCode.ACCOUNT_NOT_ACTIVE,
    });
    expect(await balance(target.accountId)).toBe('0');
  });
});
