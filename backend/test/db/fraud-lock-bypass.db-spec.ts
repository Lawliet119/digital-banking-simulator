import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';

type App = Awaited<ReturnType<typeof startDepositApp>>;

/** A lock for confirmed fraud is permanent, whatever a single operator or the API's own role does. */
describe('fraud lock bypass', () => {
  let db: TempDatabase;
  let app: App;
  let operatorToken: string;

  const post = (accountId: string, action: 'lock' | 'unlock', reason: string) =>
    request(app.url)
      .post(`/v1/operator/accounts/${accountId}/${action}`)
      .auth(operatorToken, { type: 'bearer' })
      .send({ reason });

  const rowOf = async (accountId: string): Promise<{ status: string; lockReason: string }> => {
    const [row] = await db.runner.query(
      'SELECT status, lock_reason AS "lockReason" FROM accounts WHERE id = $1',
      [accountId],
    );
    return row as { status: string; lockReason: string };
  };

  async function asApi(sql: string, args: unknown[]): Promise<void> {
    await db.runner.startTransaction();
    try {
      await db.runner.query('SET LOCAL ROLE dbs_api');
      await db.runner.query(sql, args);
      await db.runner.commitTransaction();
    } catch (error) {
      await db.runner.rollbackTransaction();
      throw error;
    }
  }

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { fourEyesUnlock: true });
    operatorToken = await app.issuer.token('operator', { sub: randomUUID() });
    await request(app.url)
      .get('/v1/identity/me')
      .auth(operatorToken, { type: 'bearer' })
      .expect(200);
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it.failing(
    'TC-FR-01 một operator không tự mở được tài khoản đã khóa CONFIRMED_FRAUD',
    async () => {
      const { accountId } = await seedDepositTarget(db.runner);
      await post(accountId, 'lock', 'CONFIRMED_FRAUD').expect(200);
      expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });

      await post(accountId, 'lock', 'OPERATOR_LOCK');
      await post(accountId, 'unlock', 'OPERATOR_UNLOCK');

      expect((await rowOf(accountId)).status).toBe('LOCKED');
    },
  );

  it.failing('TC-FR-02 dbs_api không hạ được lý do của khóa thật và không mở được nó', async () => {
    const { accountId } = await seedDepositTarget(db.runner);
    await post(accountId, 'lock', 'CONFIRMED_FRAUD').expect(200);

    await expect(
      asApi(`UPDATE accounts SET lock_reason = 'OPERATOR_LOCK' WHERE id = $1`, [accountId]),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      asApi(`UPDATE accounts SET status = 'ACTIVE', lock_reason = NULL WHERE id = $1`, [accountId]),
    ).rejects.toMatchObject({ code: '42501' });

    expect(await rowOf(accountId)).toEqual({ status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD' });
  });
});
