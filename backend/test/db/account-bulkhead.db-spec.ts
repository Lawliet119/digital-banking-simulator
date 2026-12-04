import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { sampleSignUp } from '../../src/common/id-card/id-card-sample';

/**
 * Bulkhead (load test 10, fan-in): a row that many transfers wait on must not take the connection
 * pool. With TRANSFER_ACCOUNT_CONCURRENCY = 1, while one transfer waits on a held row lock, the
 * next ones into the same account are refused at once with 503 + Retry-After, change nothing, and
 * succeed when retried with the same key; other customers are served normally meanwhile.
 */
type Customer = { token: string; accountId: string };

describe('account bulkhead (TRANSFER_ACCOUNT_CONCURRENCY)', () => {
  let db: TempDatabase;
  let app: DepositApp;
  let operator: string;
  const post = (path: string, token: string, body: object, key: string | null = randomUUID()) => {
    const req = request(app.url).post(path).auth(token, { type: 'bearer' });
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  async function customer(name: string, deposit = '0'): Promise<Customer> {
    const token = await app.issuer.token('customer', { sub: randomUUID() });
    await post('/v1/customers/me', token, sampleSignUp(name), null).expect(200);
    const opened = await post('/v1/accounts', token, { type: 'CHECKING' }, null).expect(201);
    if (deposit !== '0')
      await post('/v1/operator/deposits', operator, {
        toAccountId: opened.body.id,
        amount: deposit,
      }).expect(201);
    return { token, accountId: opened.body.id };
  }
  const transfer = (from: Customer, to: Customer, amount: string, key = randomUUID()) =>
    post(
      '/v1/transfers',
      from.token,
      {
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount,
      },
      key,
    );
  const count = async (sql: string) =>
    Number(((await db.runner.query(sql)) as { n: string }[])[0].n);

  beforeEach(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    // A long lock timeout: the waiting transfer must outlast the time the test holds the row.
    app = await startDepositApp(db.url, {
      accountConcurrency: 1,
      timeouts: { lockTimeoutMs: 15000 },
    });
    operator = await app.issuer.token('operator', { sub: randomUUID() });
  }, 120000);
  afterEach(async () => {
    await app?.close();
    await db?.drop();
  });

  it('refuses at once with 503 + Retry-After while the account is busy; the same key succeeds later', async () => {
    const senders = await Promise.all([1, 2, 3, 4].map(i => customer(`Nguoi Gui ${i}`, '100000')));
    const hot = await customer('Tai Khoan Nong'),
      other = await customer('Nguoi Khac', '100000'),
      friend = await customer('Ban Be');
    // Hold the hot row as a long transaction would: the first transfer takes the only slot and waits.
    const holder = app.source.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    await holder.query('SELECT 1 FROM accounts WHERE id=$1 FOR UPDATE', [hot.accountId]);
    const transfersBefore = await count('SELECT count(*) AS n FROM transfers');
    const firstKey = randomUUID();
    const first = transfer(senders[0], hot, '1000', firstKey).then(r => r);
    await new Promise(resolve => setTimeout(resolve, 300));

    const keys = [randomUUID(), randomUUID(), randomUUID()];
    const started = Date.now();
    const refused = await Promise.all(
      senders.slice(1).map((s, i) => transfer(s, hot, '1000', keys[i])),
    );
    expect(Date.now() - started).toBeLessThan(1500);
    for (const res of refused) {
      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toMatch(/^\d+$/);
      expect(res.body.errorCode).toBe('SERVICE_TEMPORARILY_UNAVAILABLE');
    }
    // Nobody else waits: another customer's transfer and reads go through while the row is held.
    await transfer(other, friend, '5000').expect(201);
    await request(app.url)
      .get(`/v1/accounts/${other.accountId}`)
      .auth(other.token, { type: 'bearer' })
      .expect(200);

    await holder.commitTransaction();
    await holder.release();
    expect((await first).status).toBe(201);
    // The refused requests changed nothing: one transfer from `first`, one from `other`.
    expect(await count('SELECT count(*) AS n FROM transfers')).toBe(transfersBefore + 2);
    for (const [i, s] of senders.slice(1).entries())
      await transfer(s, hot, '1000', keys[i]).expect(201);
    const [{ balance }] = (await db.runner.query('SELECT balance::text FROM accounts WHERE id=$1', [
      hot.accountId,
    ])) as { balance: string }[];
    expect(balance).toBe('4000');
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  }, 60000);

  it('a donation account is not counted: donors do not lock it, so none is refused', async () => {
    const senders = await Promise.all(
      Array.from({ length: 10 }, (_, i) => customer(`Nguoi Gui ${i}`, '100000')),
    );
    const fund = await customer('Quy Tu Thien Mau');
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
      operator,
      {
        reason: 'Quy tu thien',
      },
      null,
    ).expect(200);
    const holder = app.source.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    // Held as the settlement job holds it (FOR NO KEY UPDATE, ADR-17): donors only take KEY SHARE on it.
    await holder.query('SELECT 1 FROM accounts WHERE id=$1 FOR NO KEY UPDATE', [fund.accountId]);
    const results = await Promise.all(senders.map(s => transfer(s, fund, '1000')));
    for (const res of results) expect(res.status).toBe(201);
    await holder.commitTransaction();
    await holder.release();
  }, 60000);

  it('a donation in flight does not hold back the payouts of the fund, nor an operator who locks it', async () => {
    const fund = await customer('Quy Cuu Tro Mau', '100000');
    const relief = await customer('Nguoi Nhan Mau');
    const enable = `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`;
    await post(enable, operator, { reason: 'Quy cuu tro' }, null).expect(200);
    const donation = app.source.createQueryRunner();
    await donation.connect();
    await donation.startTransaction();
    try {
      // What the foreign key of a donation's INSERT INTO transfers takes on the fund until it commits.
      await donation.query('SELECT 1 FROM accounts WHERE id=$1 FOR KEY SHARE', [fund.accountId]);
      await donation.query("SET LOCAL idle_in_transaction_session_timeout = '60s'");
      const started = Date.now();
      await transfer(fund, relief, '1000').expect(201);
      await post(enable, operator, { reason: 'Quy cuu tro' }, null).expect(200);
      await post(
        `/v1/operator/accounts/${fund.accountId}/lock`,
        operator,
        { reason: 'Nghi ngo gian lan' },
        null,
      ).expect(200);
      expect(Date.now() - started).toBeLessThan(10000); // lock_timeout is 15 s here
    } finally {
      await donation.rollbackTransaction();
      await donation.release();
    }
  }, 90000);
});
