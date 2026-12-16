import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { lockForever, lockLegacy, putUnderReview, releaseForTest } from '../support/account-lock';

type App = Awaited<ReturnType<typeof startDepositApp>>;
type State = [status: 'ACTIVE' | 'LOCKED', lockReason: string | null];

/** A lock for confirmed fraud is permanent, whatever a single operator or the API's own role does. */
describe('fraud lock bypass', () => {
  let db: TempDatabase;
  let app: App;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const operator = async (kind: 'maker' | 'checker') => {
    const sub = randomUUID();
    const token = await app.issuer.token('operator', { sub });
    await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
    const id = (
      (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[]
    )[0].id;
    await q(`INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,'operator',$3)`, [
      id,
      `${kind}-${sub.slice(0, 8)}@dbs.local`,
      kind,
    ]);
    return { token, id };
  };

  const rowOf = async (accountId: string): Promise<{ status: string; lockReason: string }> => {
    const [row] = (await q(
      'SELECT status, lock_reason AS "lockReason" FROM accounts WHERE id = $1',
      [accountId],
    )) as { status: string; lockReason: string }[];
    return row;
  };

  async function asApi(sql: string, args: unknown[]): Promise<void> {
    await db.runner.startTransaction();
    try {
      await q('SET LOCAL ROLE dbs_api');
      await q(sql, args);
      await db.runner.commitTransaction();
    } catch (error) {
      await db.runner.rollbackTransaction();
      throw error;
    }
  }

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { workflow: true });
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('TC-FR-01 một operator không tự mở được tài khoản đã khóa CONFIRMED_FRAUD', async () => {
    const maker = await operator('maker');
    const checker = await operator('checker');
    const { accountId } = await seedDepositTarget(db.runner);
    const [account] = (await q('SELECT account_number AS n FROM accounts WHERE id = $1', [
      accountId,
    ])) as { n: string }[];
    const started = await request(app.url)
      .post('/v1/workflows/fraud-review/start')
      .auth(maker.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ input: { accountNumber: account.n, checker: checker.id, reason: 'other' } })
      .expect(202);
    const [task] = (await q('SELECT id FROM workflow_tasks WHERE instance_id = $1', [
      started.body.instanceId,
    ])) as { id: string }[];
    await request(app.url)
      .post(`/v1/workflow-tasks/${task.id}/decide`)
      .auth(checker.token, { type: 'bearer' })
      .send({ decision: 'approved', note: 'Đã kiểm tra' })
      .expect(200);
    expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });

    for (const [action, reason] of [
      ['lock', 'OPERATOR_LOCK'],
      ['unlock', 'OPERATOR_UNLOCK'],
    ]) {
      await request(app.url)
        .post(`/v1/operator/accounts/${accountId}/${action}`)
        .auth(maker.token, { type: 'bearer' })
        .send({ reason })
        .expect(404);
    }

    expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });
  });

  it.each([
    ['get', '/v1/operator/approvals'],
    ['post', `/v1/operator/approvals/${randomUUID()}/approve`],
    ['post', `/v1/operator/approvals/${randomUUID()}/reject`],
    ['get', '/v1/operator/graph-alerts/1/lock-preview'],
    ['post', '/v1/operator/graph-alerts/1/reopen'],
    ['post', '/v1/operator/deposits'],
  ] as const)('TC-FR-05 %s %s no longer exists', async (method, path) => {
    const token = await app.issuer.token('operator', { sub: randomUUID() });
    await request(app.url)[method](path).auth(token, { type: 'bearer' }).expect(404);
  });

  it('TC-FR-02 dbs_api không hạ được lý do của khóa thật và không mở được nó', async () => {
    const { accountId } = await seedDepositTarget(db.runner);
    await lockForever(db.runner, accountId);

    await expect(
      asApi(`UPDATE accounts SET lock_reason = 'OPERATOR_LOCK' WHERE id = $1`, [accountId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApi(`UPDATE accounts SET status = 'ACTIVE', lock_reason = NULL WHERE id = $1`, [accountId]),
    ).rejects.toMatchObject({ code: '42501' });

    expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });
  });

  const states: State[] = [
    ['ACTIVE', null],
    ['LOCKED', null],
    ['LOCKED', 'UNDER_REVIEW'],
    ['LOCKED', 'CONFIRMED_FRAUD'],
    ['LOCKED', 'SUSPICIOUS_ACTIVITY'],
    ['LOCKED', 'COMPLIANCE_HOLD'],
    ['LOCKED', 'CUSTOMER_REQUEST'],
    ['LOCKED', 'OPERATOR_LOCK'],
  ];
  const allowed = new Set([
    'ACTIVE/null -> LOCKED/UNDER_REVIEW',
    'LOCKED/UNDER_REVIEW -> LOCKED/CONFIRMED_FRAUD',
    'LOCKED/UNDER_REVIEW -> ACTIVE/null',
  ]);
  const name = ([status, reason]: State) => `${status}/${String(reason)}`;
  const moves = states.flatMap(from =>
    states
      .filter(to => name(to) !== name(from))
      .map(to => [`${name(from)} -> ${name(to)}`, from, to] as const),
  );

  it.each(moves)('TC-FR-03 %s', async (move, from, to) => {
    const { accountId } = await seedDepositTarget(db.runner);
    if (from[0] === 'LOCKED') await lockLegacy(db.runner, accountId, from[1]);
    else await releaseForTest(db.runner, accountId);

    const update = q('UPDATE accounts SET status = $2, lock_reason = $3 WHERE id = $1', [
      accountId,
      ...to,
    ]);

    if (allowed.has(move)) {
      await update;
      expect(await rowOf(accountId)).toEqual({ status: to[0], lockReason: to[1] });
    } else {
      await expect(update).rejects.toMatchObject({ code: '42501' });
      expect(await rowOf(accountId)).toEqual({ status: from[0], lockReason: from[1] });
    }
  });

  it('TC-FR-04 a permanently locked account still takes writes that leave its lock alone', async () => {
    const { accountId } = await seedDepositTarget(db.runner);
    await lockForever(db.runner, accountId);

    await q(
      `UPDATE accounts SET status = status, lock_reason = lock_reason, updated_at = clock_timestamp()
        WHERE id = $1`,
      [accountId],
    );

    expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });
  });

  it('TC-FR-04 a review lock is only a review lock while its reason says so', async () => {
    const { accountId } = await seedDepositTarget(db.runner);
    await putUnderReview(db.runner, accountId);
    expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'UNDER_REVIEW' });
  });
});
