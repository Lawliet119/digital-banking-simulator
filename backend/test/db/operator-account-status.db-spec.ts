import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { ErrorCode } from '@common/errors/error-code.enum';
import { validateEvent } from '@common/events';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { SUSPENDED_READ_ROUTES } from '../../src/modules/accounts/suspended-customer.guard';
import { fundAccount, postFixtureDeposit } from '../support/fund';
import { fraudReview, lockLegacy } from '../support/account-lock';

type App = Awaited<ReturnType<typeof startDepositApp>>;

/**
 * DBS-113 UC-11 / FR-ACC-03 / FR-ID-05 / BR-13: what a locked account does to its owner and to money.
 * Who may lock or release, and how, is `fraud-review-workflow` and `fraud-lock-bypass` (ADR-26).
 */
describe('DBS-113 a locked account and its owner', () => {
  let db: TempDatabase;
  let app: App;

  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const locking = fraudReview(() => app, q);

  const deposit = (toAccountId: string, amount: string) =>
    postFixtureDeposit(app, toAccountId, amount);

  const transfer = (fromAccountId: string, toAccountId: string, amount: string, token: string) =>
    request(app.url)
      .post('/v1/transfers')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ fromAccountId, toAccountId, amount });

  async function customer(name: string, status: 'ACTIVE' | 'LOCKED' = 'ACTIVE') {
    const row = await seedDepositTarget(db.runner, status);
    await q('UPDATE customers SET full_name = $2 WHERE id = $1', [row.customerId, name]);
    return row;
  }

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { workflow: true });
  });

  afterEach(async () => {
    const inv = await checkLedgerInvariants(db.runner);
    expect(inv.status).toBe('PASS');
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('TC-113-04 revokes active sessions on lock (AC-11.1) and rejects transfers/deposits to or from a LOCKED account until unlocked (AC-11.2)', async () => {
    const a = await customer('Phạm Quốc Bảo');
    const b = await customer('Đặng Ngọc Mai');
    await fundAccount(app, a.accountId, '1000000');
    await fundAccount(app, b.accountId, '500000');

    await locking.lock(a.accountId);

    const [userRow] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [a.userId]);
    const revokedSec = Math.floor((userRow.sessions_revoked_at as Date).getTime() / 1000);

    // (1) Pre-lock token (iat == revokedSec) is immediately rejected with 401 SESSION_REVOKED
    const oldTokenA = await app.issuer.token('customer', { sub: a.sub, iat: revokedSec });
    const oldSessionRes = await request(app.url)
      .get('/v1/accounts')
      .auth(oldTokenA, { type: 'bearer' })
      .expect(401);
    expect(oldSessionRes.body.errorCode).toBe(ErrorCode.SESSION_REVOKED);

    // (2) Customer B transfers to LOCKED account A -> 422 ACCOUNT_NOT_ACTIVE (REJECTED row persisted)
    const tokenB = await app.issuer.token('customer', { sub: b.sub, iat: revokedSec + 1 });
    const bToA = await transfer(b.accountId, a.accountId, '100000', tokenB).expect(422);
    expect(bToA.body.errorCode).toBe(ErrorCode.ACCOUNT_NOT_ACTIVE);
    expect(bToA.body.transferId).toMatch(/^[0-9a-f-]{36}$/);

    // (3) Customer A re-authenticates (iat = revokedSec + 1) and tries to transfer from LOCKED account A
    // -> 403 ACCOUNT_SUSPENDED (ML M10: the owner of a LOCKED account is suspended); operator tries to
    // deposit into LOCKED account A -> 422 ACCOUNT_NOT_ACTIVE
    const freshTokenA = await app.issuer.token('customer', { sub: a.sub, iat: revokedSec + 1 });
    const aToB = await transfer(a.accountId, b.accountId, '100000', freshTokenA).expect(403);
    expect(aToB.body.errorCode).toBe(ErrorCode.ACCOUNT_SUSPENDED);

    const depLocked = await deposit(a.accountId, '50000');
    expect(depLocked.errorCode).toBe(ErrorCode.ACCOUNT_NOT_ACTIVE);

    const [balA, balB] = await Promise.all([
      q('SELECT balance FROM accounts WHERE id = $1', [a.accountId]),
      q('SELECT balance FROM accounts WHERE id = $1', [b.accountId]),
    ]);
    expect(balA[0].balance).toBe('1000000');
    expect(balB[0].balance).toBe('500000');

    // (4) After unlocking account A, customer B transfers 100,000 to A -> 201 COMPLETED
    await locking.release(a.accountId);
    const completed = await transfer(b.accountId, a.accountId, '100000', tokenB).expect(201);
    expect(completed.body).toMatchObject({
      status: 'COMPLETED',
    });
    expect(completed.body.transferId).toMatch(/^[0-9a-f-]{36}$/);
    const [afterBalA, afterBalB] = await Promise.all([
      q('SELECT balance FROM accounts WHERE id = $1', [a.accountId]),
      q('SELECT balance FROM accounts WHERE id = $1', [b.accountId]),
    ]);
    expect(afterBalA[0].balance).toBe('1100000');
    expect(afterBalB[0].balance).toBe('400000');
  });

  it('TC-M10-SUSP-01 a customer with one LOCKED account (of two) gets 403 ACCOUNT_SUSPENDED on every customer route but the BL-473 reads, staff and /v1/identity/me are untouched, and an unlock restores access', async () => {
    const a = await customer('Lương Văn Khải');
    const b = await customer('Tạ Thu Hà');
    const second = randomUUID();
    await q("INSERT INTO accounts(id,customer_id,type,status) VALUES($1,$2,'CHECKING','ACTIVE')", [
      second,
      a.customerId,
    ]);
    await fundAccount(app, second, '300000');
    await fundAccount(app, b.accountId, '300000');

    await locking.lock(a.accountId);
    const [userRow] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [a.userId]);
    const fresh = Math.floor((userRow.sessions_revoked_at as Date).getTime() / 1000) + 1;
    const tokenA = await app.issuer.token('customer', { sub: a.sub, iat: fresh });
    const tokenB = await app.issuer.token('customer', { sub: b.sub, iat: fresh });

    const asA = (method: 'get' | 'post', path: string) =>
      request(app.url)[method](path).auth(tokenA, { type: 'bearer' });
    const blocked = {
      profile: await asA('get', '/v1/customers/me'),
      limits: await asA('get', `/v1/accounts/${second}/limits`),
      insights: await asA('get', '/v1/insights/summary'),
      transfer: await transfer(second, b.accountId, '10000', tokenA),
    };
    for (const [route, res] of Object.entries(blocked)) {
      expect([route, res.status, res.body.errorCode]).toEqual([
        route,
        403,
        ErrorCode.ACCOUNT_SUSPENDED,
      ]);
      expect(JSON.stringify(res.body)).not.toMatch(/fraud|CONFIRMED|lock_reason/i);
    }
    // Nothing was moved and no transfer row was written for the blocked request.
    const [bal] = await q('SELECT balance FROM accounts WHERE id = $1', [second]);
    expect(bal.balance).toBe('300000');
    const [{ n }] = await q('SELECT count(*)::int AS n FROM transfers WHERE from_account_id = $1', [
      second,
    ]);
    expect(n).toBe(0);

    // BL-473: the customer still reads their accounts, balances and history.
    const list = await asA('get', '/v1/accounts').expect(200);
    expect(list.body).toHaveLength(2);
    await asA('get', `/v1/accounts/${second}`).expect(200);
    await asA('get', `/v1/accounts/${second}/transactions`).expect(200);

    // Not a customer route: the app still knows who signed in, so it can show the suspension screen.
    await asA('get', '/v1/identity/me').expect(200);
    // Other customers and staff are untouched; a transfer to the customer's ACTIVE account still works.
    await request(app.url).get('/v1/accounts').auth(tokenB, { type: 'bearer' }).expect(200);
    await transfer(b.accountId, second, '10000', tokenB).expect(201);
    await fundAccount(app, second, '10000');

    await locking.release(a.accountId);
    await asA('get', '/v1/customers/me').expect(200);
  });

  it('TC-M10-P1-01 (BL-468) a blocked write leaves one customer.suspended_attempt line per user and minute, a blocked read none', async () => {
    const a = await customer('Đinh Văn Thử');
    const b = await customer('Mai Thị Nhận');
    await fundAccount(app, a.accountId, '300000');
    await locking.lock(a.accountId);
    const [userRow] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [a.userId]);
    const fresh = Math.floor((userRow.sessions_revoked_at as Date).getTime() / 1000) + 1;
    const tokenA = await app.issuer.token('customer', { sub: a.sub, iat: fresh });
    const lines = () =>
      q(
        `SELECT actor_role, outcome, target_type, target_id, metadata FROM audit_log
          WHERE action = 'customer.suspended_attempt' AND actor_user_id = $1 ORDER BY occurred_at`,
        [a.userId],
      ) as Promise<Record<string, unknown>[]>;
    // Keep the three requests inside one minute: start early in a minute.
    const [{ s }] = await q('SELECT extract(second FROM clock_timestamp())::float8 AS s');
    if ((s as number) > 45) await new Promise(r => setTimeout(r, (61 - (s as number)) * 1000));

    await request(app.url).get('/v1/customers/me').auth(tokenA, { type: 'bearer' }).expect(403);
    expect(await lines()).toEqual([]);

    const blocked = await transfer(a.accountId, b.accountId, '10000', tokenA).expect(403);
    expect(blocked.body.errorCode).toBe(ErrorCode.ACCOUNT_SUSPENDED);
    expect(await lines()).toEqual([
      {
        actor_role: 'customer',
        outcome: 'DENIED',
        target_type: 'route',
        target_id: 'POST /v1/transfers',
        metadata: { reason: ErrorCode.ACCOUNT_SUSPENDED },
      },
    ]);

    // A second write in the same minute (another route) adds nothing; the body never reaches the audit.
    await request(app.url)
      .post('/v1/accounts')
      .auth(tokenA, { type: 'bearer' })
      .send({ type: 'CHECKING' })
      .expect(403);
    await transfer(a.accountId, b.accountId, '10000', tokenA).expect(403);
    const after = await lines();
    expect(after).toHaveLength(1);
    expect(JSON.stringify(after)).not.toMatch(/10000|CHECKING/);
    await locking.release(a.accountId);
  });

  it('TC-M10-P7-01 (BL-472, ADR-26) the guard blocks the whole app for a review or investigation lock, not for an old operational one, and no lock changes its reason to another', async () => {
    const cases: [reason: string | null, blocks: boolean][] = [
      ['UNDER_REVIEW', true],
      ['CONFIRMED_FRAUD', true],
      // Locks from before ADR-26: they stay as they are.
      ['SUSPICIOUS_ACTIVITY', true],
      ['COMPLIANCE_HOLD', true],
      [null, true],
      ['CUSTOMER_REQUEST', false],
      ['OPERATOR_LOCK', false],
    ];
    const b = await customer('Trần Văn Đích');
    for (const [reason, blocks] of cases) {
      const a = await customer(`Khách ${reason ?? 'cũ'}`);
      await fundAccount(app, a.accountId, '200000');
      await lockLegacy(db.runner, a.accountId, reason);
      const token = await app.issuer.token('customer', { sub: a.sub });
      // GET /v1/customers/me is the probe: every customer page asks for it first (BL-473 keeps it blocked).
      const profile = await request(app.url)
        .get('/v1/customers/me')
        .auth(token, { type: 'bearer' });
      expect([reason, profile.status]).toEqual([reason, blocks ? 403 : 200]);
      if (blocks) expect(profile.body.errorCode).toBe(ErrorCode.ACCOUNT_SUSPENDED);
      // Either way the account list shows the account LOCKED, never why (BL-473 for a suspended customer).
      const list = await request(app.url)
        .get('/v1/accounts')
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(list.body).toEqual([expect.objectContaining({ id: a.accountId, status: 'LOCKED' })]);
      expect(JSON.stringify(list.body)).not.toMatch(
        /FRAUD|SUSPICIOUS|COMPLIANCE|REQUEST|OPERATOR_LOCK|UNDER_REVIEW|lock_reason|lockReason/,
      );
      // The locked account cannot send: 403 for a suspended customer, 422 otherwise.
      const sent = await transfer(a.accountId, b.accountId, '10000', token);
      expect([reason, sent.status]).toEqual([reason, blocks ? 403 : 422]);
    }

    // The bypass ADR-26 closes: relabelling a fraud lock as an operational one, in either direction.
    for (const [from, to] of [
      ['CONFIRMED_FRAUD', 'OPERATOR_LOCK'],
      ['CUSTOMER_REQUEST', 'CONFIRMED_FRAUD'],
      [null, 'CUSTOMER_REQUEST'],
    ] as const) {
      const c = await customer('Lâm Thị Đổi');
      await lockLegacy(db.runner, c.accountId, from);
      await expect(
        q('UPDATE accounts SET lock_reason = $2 WHERE id = $1', [c.accountId, to]),
      ).rejects.toMatchObject({ driverError: { code: '42501' } });
      expect(
        await q('SELECT status, lock_reason FROM accounts WHERE id = $1', [c.accountId]),
      ).toEqual([{ status: 'LOCKED', lock_reason: from }]);
    }
  });

  it('TC-M10-P4-01 (BL-473) a suspended customer reads exactly the allowlisted routes; every other customer route of the OpenAPI document answers 403 ACCOUNT_SUSPENDED', async () => {
    const a = await customer('Kiều Chỉ Đọc');
    await fundAccount(app, a.accountId, '250000');
    await locking.lock(a.accountId);
    const [{ id: transferId }] = await q(
      "SELECT id::text AS id FROM transfers WHERE to_account_id = $1 AND type = 'DEPOSIT'",
      [a.accountId],
    );
    const [u] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [a.userId]);
    const iat = Math.floor((u.sessions_revoked_at as Date).getTime() / 1000) + 1;
    const token = await app.issuer.token('customer', { sub: a.sub, iat });

    const document = JSON.parse(
      readFileSync(resolve(__dirname, '../../../docs/deliverables/openapi.json'), 'utf8'),
    ) as { paths: Record<string, Record<string, unknown>> };
    const customerPath = /^\/v1\/(accounts|customers|insights|funds|transfers|notifications)(\/|$)/;
    const operations = Object.entries(document.paths)
      .filter(([path]) => customerPath.test(path))
      .flatMap(([path, ops]) =>
        Object.keys(ops).map(
          method => `${method.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`,
        ),
      );
    expect(operations.length).toBeGreaterThanOrEqual(16);
    // The allowlist names only routes that exist, and every one is a read.
    expect([...SUSPENDED_READ_ROUTES].sort()).toEqual([
      'GET /v1/accounts',
      'GET /v1/accounts/:id',
      'GET /v1/accounts/:id/transactions',
      'GET /v1/notifications',
    ]);
    for (const route of SUSPENDED_READ_ROUTES) expect(operations).toContain(route);

    const seen: [string, number, string | undefined][] = [];
    const unmounted: string[] = [];
    for (const operation of operations) {
      const [method, template] = operation.split(' ') as [string, string];
      const id = template.startsWith('/v1/transfers') ? transferId : a.accountId;
      const path = template.replace(':id', id as string);
      const call = request(app.url)
        [method.toLowerCase() as 'get' | 'post'](path)
        .auth(token, { type: 'bearer' });
      const res = method === 'GET' ? await call : await call.send({});
      const body = res.body as { errorCode?: string; detail?: unknown } | undefined;
      // Nest's own 404: the route is not mounted in this app, so no guard ran.
      if (res.status === 404 && /^Cannot (GET|POST)/.test(String(body?.detail))) {
        unmounted.push(operation);
      } else {
        seen.push([operation, res.status, body?.errorCode]);
      }
    }
    // The notification module is not in this app: notification-detail.db-spec checks its two routes.
    expect(unmounted).toEqual(['GET /v1/notifications', 'POST /v1/notifications/read']);
    for (const [operation, status, errorCode] of seen) {
      if (SUSPENDED_READ_ROUTES.has(operation)) {
        expect([operation, status]).toEqual([operation, 200]);
      } else {
        expect([operation, status, errorCode]).toEqual([
          operation,
          403,
          ErrorCode.ACCOUNT_SUSPENDED,
        ]);
      }
    }
    // The open reads write no attempt line; the blocked writes write one (BL-468, one per minute).
    const attempts = await q(
      "SELECT count(*)::int AS n FROM audit_log WHERE action = 'customer.suspended_attempt' AND actor_user_id = $1",
      [a.userId],
    );
    expect(attempts[0].n).toBeGreaterThanOrEqual(1);
  });

  it('TC-113-05 never leaks the lock reason or the run holding the lock in outbox events or any customer response (BR-13, T14)', async () => {
    const a = await customer('Vũ Thanh Tùng');
    const b = await customer('Ngô Bảo Châu');
    await fundAccount(app, a.accountId, '1000000');

    const lockRes = await locking.lock(a.accountId);
    const instanceId = lockRes.body.instanceId as string;
    const [userRow] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [a.userId]);
    const revokedSec = Math.floor((userRow.sessions_revoked_at as Date).getTime() / 1000);
    const freshTokenA = await app.issuer.token('customer', { sub: a.sub, iat: revokedSec + 1 });

    // ML M10: while LOCKED the customer routes answer 403 ACCOUNT_SUSPENDED, but the BL-473 reads; none leaks.
    const rejectedTx = await transfer(a.accountId, b.accountId, '100000', freshTokenA).expect(403);
    const [{ id: transferId }] = await q(
      "SELECT id FROM transfers WHERE to_account_id = $1 AND type = 'DEPOSIT'",
      [a.accountId],
    );
    const read = (path: string, status: number) =>
      request(app.url).get(path).auth(freshTokenA, { type: 'bearer' }).expect(status);
    const listAccounts = await read('/v1/accounts', 200);
    const getAccount = await read(`/v1/accounts/${a.accountId}`, 200);
    const getTransactions = await read(`/v1/accounts/${a.accountId}/transactions`, 200);
    const getTransfer = await read(`/v1/transfers/${transferId as string}`, 403);
    for (const res of [rejectedTx, getTransfer]) {
      expect(res.body.errorCode).toBe(ErrorCode.ACCOUNT_SUSPENDED);
    }
    expect(getAccount.body).toMatchObject({ id: a.accountId, status: 'LOCKED' });
    const outboxRows = await q(
      "SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged'",
      [a.accountId],
    );
    expect(outboxRows).toHaveLength(1);
    expect(validateEvent(outboxRows[0].payload).ok).toBe(true);

    const combined = JSON.stringify({
      outbox: outboxRows,
      rejectedTx: rejectedTx.body,
      listAccounts: listAccounts.body,
      getAccount: getAccount.body,
      getTransactions: getTransactions.body,
      getTransfer: getTransfer.body,
    });
    // The 403 says the lock is under review (ADR-26); nothing else the customer gets does.
    expect(
      JSON.stringify([outboxRows, listAccounts.body, getAccount.body, getTransactions.body]),
    ).not.toContain('UNDER_REVIEW');
    for (const secret of [
      instanceId,
      'CONFIRMED_FRAUD',
      'fraud',
      'lock_reason',
      'review_instance',
    ]) {
      expect(combined).not.toContain(secret);
    }
  });
});
