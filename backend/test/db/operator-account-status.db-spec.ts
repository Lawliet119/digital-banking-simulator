import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import request from 'supertest';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { ErrorCode } from '@common/errors/error-code.enum';
import { validateEvent } from '@common/events';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { SUSPENDED_READ_ROUTES } from '../../src/modules/accounts/suspended-customer.guard';

type App = Awaited<ReturnType<typeof startDepositApp>>;

const FUNDING = '00000000-0000-4000-8000-000000000001';
const LOCK_ACTION = 'account.lock';
const UNLOCK_ACTION = 'account.unlock';
const RESPONSE_KEYS = ['id', 'status', 'type', 'updatedAt'];

function fp(reason: string): string {
  return createHash('sha256')
    .update(reason.normalize('NFC').trim(), 'utf8')
    .digest('hex')
    .slice(0, 32);
}

/**
 * DBS-113 UC-11 / FR-ACC-03 / FR-ID-05 / BR-12 / BR-13:
 * Operator locks or unlocks a customer account in one transaction with session revocation (on lock),
 * fail-closed audit, and `AccountStatusChanged` outbox emission.
 */
describe('DBS-113 operator account lock and unlock', () => {
  let db: TempDatabase;
  let app: App;
  let operatorToken: string;
  let operatorId: string;

  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const lockReq = (accountId: string, body: unknown, token = operatorToken) =>
    request(app.url)
      .post(`/v1/operator/accounts/${accountId}/lock`)
      .auth(token, { type: 'bearer' })
      .send(body as object);

  const unlockReq = (accountId: string, body: unknown, token = operatorToken) =>
    request(app.url)
      .post(`/v1/operator/accounts/${accountId}/unlock`)
      .auth(token, { type: 'bearer' })
      .send(body as object);

  const deposit = (toAccountId: string, amount: string, token = operatorToken) =>
    request(app.url)
      .post('/v1/operator/deposits')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ toAccountId, amount });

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
    app = await startDepositApp(db.url, { timeouts: { lockTimeoutMs: 250 } });
    operatorToken = await app.issuer.token('operator', { sub: randomUUID() });
    const me = await request(app.url)
      .get('/v1/identity/me')
      .auth(operatorToken, { type: 'bearer' })
      .expect(200);
    operatorId = me.body.userId as string;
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

  it('TC-113-01 locks an ACTIVE account in one transaction: status=LOCKED, sessions_revoked_at, audit_log, and AccountStatusChanged outbox (including uppercase :id)', async () => {
    const minhAnh = await customer('Nguyễn Minh Anh');
    await deposit(minhAnh.accountId, '2000000').expect(201);

    const [beforeUser] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      minhAnh.userId,
    ]);
    expect(beforeUser.sessions_revoked_at).toBeNull();

    const res = await lockReq(minhAnh.accountId.toUpperCase(), {
      reason: 'CONFIRMED_FRAUD',
    }).expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body).sort()).toEqual(RESPONSE_KEYS);
    expect(res.body).toMatchObject({
      id: minhAnh.accountId,
      type: 'CHECKING',
      status: 'LOCKED',
    });
    expect(new Date(res.body.updatedAt).toISOString()).toBe(res.body.updatedAt);
    expect(JSON.stringify(res.body)).not.toMatch(/balance|2000000|reason|CONFIRMED_FRAUD/i);

    const [accRow] = await q(
      'SELECT status, updated_at AS "updatedAt" FROM accounts WHERE id = $1',
      [minhAnh.accountId],
    );
    expect(accRow.status).toBe('LOCKED');
    expect((accRow.updatedAt as Date).toISOString()).toBe(res.body.updatedAt);

    const [userRow] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      minhAnh.userId,
    ]);
    expect(userRow.sessions_revoked_at).toBeInstanceOf(Date);

    const correlationId = res.headers['x-correlation-id'];
    const audits = await q(
      'SELECT actor_user_id, actor_role, action, outcome, target_type, target_id, metadata, occurred_at FROM audit_log WHERE correlation_id = $1',
      [correlationId],
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_user_id: operatorId,
      actor_role: 'operator',
      action: LOCK_ACTION,
      outcome: 'SUCCESS',
      target_type: 'account',
      target_id: minhAnh.accountId,
      metadata: {
        id: fp('CONFIRMED_FRAUD'),
        reason: 'CONFIRMED_FRAUD',
      },
    });
    expect(audits[0].occurred_at).toBeInstanceOf(Date);

    const outboxRows = await q(
      "SELECT event_type, aggregate_id, payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged'",
      [minhAnh.accountId],
    );
    expect(outboxRows).toHaveLength(1);
    const payload = outboxRows[0].payload as Record<string, unknown>;
    const validated = validateEvent(payload);
    expect(validated.ok).toBe(true);
    expect(payload).toMatchObject({
      eventType: 'AccountStatusChanged',
      occurredAt: res.body.updatedAt,
      correlationId,
      accountId: minhAnh.accountId,
      ownerUserId: minhAnh.userId,
      newStatus: 'LOCKED',
      changedByUserId: operatorId,
    });
    expect(payload).not.toHaveProperty('reason');
  });

  it('TC-113-02 unlocks a LOCKED account in one transaction: status=ACTIVE, preserves sessions_revoked_at, records audit_log and AccountStatusChanged outbox', async () => {
    const thuHa = await customer('Trần Thu Hà');
    await lockReq(thuHa.accountId, { reason: 'SUSPICIOUS_ACTIVITY' }).expect(200);

    const [lockedUser] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      thuHa.userId,
    ]);
    const revokedAtBefore = lockedUser.sessions_revoked_at as Date;
    expect(revokedAtBefore).toBeInstanceOf(Date);

    const freeTextReason = '  Khách đã xác minh chính chủ tại quầy  ';
    const res = await unlockReq(thuHa.accountId, { reason: freeTextReason }).expect(200);

    expect(res.headers['cache-control']).toBe('no-store');
    expect(Object.keys(res.body).sort()).toEqual(RESPONSE_KEYS);
    expect(res.body).toMatchObject({
      id: thuHa.accountId,
      type: 'CHECKING',
      status: 'ACTIVE',
    });

    const [accRow] = await q('SELECT status FROM accounts WHERE id = $1', [thuHa.accountId]);
    expect(accRow.status).toBe('ACTIVE');

    const [afterUser] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      thuHa.userId,
    ]);
    expect((afterUser.sessions_revoked_at as Date).toISOString()).toBe(
      revokedAtBefore.toISOString(),
    );

    const correlationId = res.headers['x-correlation-id'];
    const audits = await q(
      'SELECT actor_user_id, actor_role, action, outcome, target_type, target_id, metadata FROM audit_log WHERE correlation_id = $1',
      [correlationId],
    );
    expect(audits).toEqual([
      {
        actor_user_id: operatorId,
        actor_role: 'operator',
        action: UNLOCK_ACTION,
        outcome: 'SUCCESS',
        target_type: 'account',
        target_id: thuHa.accountId,
        metadata: {
          id: fp('Khách đã xác minh chính chủ tại quầy'),
          reason: 'OPERATOR_UNLOCK',
        },
      },
    ]);

    const outboxRows = await q(
      "SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged' ORDER BY id ASC",
      [thuHa.accountId],
    );
    expect(outboxRows).toHaveLength(2);
    expect(outboxRows[1].payload).toMatchObject({
      eventType: 'AccountStatusChanged',
      occurredAt: res.body.updatedAt,
      correlationId,
      accountId: thuHa.accountId,
      ownerUserId: thuHa.userId,
      newStatus: 'ACTIVE',
      changedByUserId: operatorId,
    });
  });

  it('TC-113-03 is idempotent when already in the target status: no extra AccountStatusChanged outbox event and no sessions_revoked_at update, but records an audit row', async () => {
    const target = await customer('Lê Hoàng Nam');

    // Already ACTIVE -> calling /unlock does not change updatedAt or emit outbox, still audits
    const [initialAcc] = await q('SELECT updated_at AS "updatedAt" FROM accounts WHERE id = $1', [
      target.accountId,
    ]);
    const unlockAlreadyActive = await unlockReq(target.accountId, {
      reason: 'CUSTOMER_REQUEST',
    }).expect(200);
    expect(unlockAlreadyActive.body).toEqual({
      id: target.accountId,
      type: 'CHECKING',
      status: 'ACTIVE',
      updatedAt: (initialAcc.updatedAt as Date).toISOString(),
    });
    const outboxAfterNoopUnlock = await q(
      "SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged'",
      [target.accountId],
    );
    expect(outboxAfterNoopUnlock[0].n).toBe(0);

    // Transition ACTIVE -> LOCKED (1st lock)
    const firstLock = await lockReq(target.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(200);
    const [afterFirstLockUser] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      target.userId,
    ]);

    // Already LOCKED -> calling /lock again (2nd lock)
    const secondLock = await lockReq(target.accountId, { reason: 'COMPLIANCE_HOLD' }).expect(200);
    expect(secondLock.body).toEqual(firstLock.body);

    const [afterSecondLockUser] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      target.userId,
    ]);
    expect((afterSecondLockUser.sessions_revoked_at as Date).toISOString()).toBe(
      (afterFirstLockUser.sessions_revoked_at as Date).toISOString(),
    );

    const outboxRows = await q(
      "SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged'",
      [target.accountId],
    );
    expect(outboxRows[0].n).toBe(1);

    const auditRows = await q(
      'SELECT action, metadata FROM audit_log WHERE target_type = $1 AND target_id = $2 ORDER BY id ASC',
      ['account', target.accountId],
    );
    expect(auditRows).toEqual([
      {
        action: UNLOCK_ACTION,
        metadata: { id: fp('CUSTOMER_REQUEST'), reason: 'CUSTOMER_REQUEST' },
      },
      {
        action: LOCK_ACTION,
        metadata: { id: fp('CONFIRMED_FRAUD'), reason: 'CONFIRMED_FRAUD' },
      },
      {
        action: LOCK_ACTION,
        metadata: { id: fp('COMPLIANCE_HOLD'), reason: 'COMPLIANCE_HOLD' },
      },
    ]);
  });

  it('TC-113-04 revokes active sessions on lock (AC-11.1) and rejects transfers/deposits to or from a LOCKED account until unlocked (AC-11.2)', async () => {
    const a = await customer('Phạm Quốc Bảo');
    const b = await customer('Đặng Ngọc Mai');
    await deposit(a.accountId, '1000000').expect(201);
    await deposit(b.accountId, '500000').expect(201);

    await lockReq(a.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(200);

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

    const depLocked = await deposit(a.accountId, '50000').expect(422);
    expect(depLocked.body.errorCode).toBe(ErrorCode.ACCOUNT_NOT_ACTIVE);

    const [balA, balB] = await Promise.all([
      q('SELECT balance FROM accounts WHERE id = $1', [a.accountId]),
      q('SELECT balance FROM accounts WHERE id = $1', [b.accountId]),
    ]);
    expect(balA[0].balance).toBe('1000000');
    expect(balB[0].balance).toBe('500000');

    // (4) After unlocking account A, customer B transfers 100,000 to A -> 201 COMPLETED
    await unlockReq(a.accountId, { reason: 'CUSTOMER_REQUEST' }).expect(200);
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
    await deposit(second, '300000').expect(201);
    await deposit(b.accountId, '300000').expect(201);

    await lockReq(a.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(200);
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
      expect(JSON.stringify(res.body)).not.toMatch(/fraud|CONFIRMED/i);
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
    await deposit(second, '10000').expect(201);

    await unlockReq(a.accountId, { reason: 'CUSTOMER_REQUEST' }).expect(200);
    await asA('get', '/v1/customers/me').expect(200);
  });

  it('TC-M10-P1-01 (BL-468) a blocked write leaves one customer.suspended_attempt line per user and minute, a blocked read none', async () => {
    const a = await customer('Đinh Văn Thử');
    const b = await customer('Mai Thị Nhận');
    await deposit(a.accountId, '300000').expect(201);
    await lockReq(a.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(200);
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
    await unlockReq(a.accountId, { reason: 'CUSTOMER_REQUEST' }).expect(200);
  });

  it('TC-M10-P7-01 (BL-472) the guard blocks the whole app only for an investigation reason; a relock changes it, an unlock clears it, a lock with no recorded reason blocks', async () => {
    const cases: [reason: string, blocks: boolean, stored: string][] = [
      ['CONFIRMED_FRAUD', true, 'CONFIRMED_FRAUD'],
      ['SUSPICIOUS_ACTIVITY', true, 'SUSPICIOUS_ACTIVITY'],
      ['COMPLIANCE_HOLD', true, 'COMPLIANCE_HOLD'],
      ['CUSTOMER_REQUEST', false, 'CUSTOMER_REQUEST'],
      ['OPERATOR_LOCK', false, 'OPERATOR_LOCK'],
      // Legacy free text is still accepted and counts as OPERATOR_LOCK.
      ['Khách báo mất điện thoại', false, 'OPERATOR_LOCK'],
    ];
    const b = await customer('Trần Văn Đích');
    for (const [reason, blocks, stored] of cases) {
      const a = await customer(`Khách ${stored}`);
      await deposit(a.accountId, '200000').expect(201);
      await lockReq(a.accountId, { reason }).expect(200);
      const [row] = await q(
        'SELECT a.lock_reason, u.sessions_revoked_at FROM accounts a, users u WHERE a.id = $1 AND u.id = $2',
        [a.accountId, a.userId],
      );
      expect([reason, row.lock_reason]).toEqual([reason, stored]);
      const iat = Math.floor((row.sessions_revoked_at as Date).getTime() / 1000) + 1;
      const token = await app.issuer.token('customer', { sub: a.sub, iat });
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
        /FRAUD|SUSPICIOUS|COMPLIANCE|REQUEST|OPERATOR_LOCK|lock_reason|lockReason/,
      );
      // The locked account cannot send: 403 for a suspended customer, 422 ACCOUNT_LOCKED otherwise.
      const sent = await transfer(a.accountId, b.accountId, '10000', token);
      expect([reason, sent.status]).toEqual([reason, blocks ? 403 : 422]);
    }

    // A relock replaces the reason: CUSTOMER_REQUEST (open) becomes CONFIRMED_FRAUD (blocked), and back.
    const c = await customer('Lâm Thị Đổi');
    await lockReq(c.accountId, { reason: 'CUSTOMER_REQUEST' }).expect(200);
    await lockReq(c.accountId, { reason: 'CONFIRMED_FRAUD', note: 'Đường dây #9' }).expect(200);
    const tokenC = async () => {
      const [u] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [c.userId]);
      const iat = Math.floor((u.sessions_revoked_at as Date).getTime() / 1000) + 1;
      return app.issuer.token('customer', { sub: c.sub, iat });
    };
    await request(app.url)
      .get('/v1/customers/me')
      .auth(await tokenC(), { type: 'bearer' })
      .expect(403);
    await lockReq(c.accountId, { reason: 'OPERATOR_LOCK' }).expect(200);
    await request(app.url)
      .get('/v1/customers/me')
      .auth(await tokenC(), { type: 'bearer' })
      .expect(200);
    // The unlock clears the reason (the CHECK forbids a reason on an ACTIVE account).
    await unlockReq(c.accountId, { reason: 'CUSTOMER_REQUEST' }).expect(200);
    expect(
      await q('SELECT status, lock_reason FROM accounts WHERE id = $1', [c.accountId]),
    ).toEqual([{ status: 'ACTIVE', lock_reason: null }]);
    await expect(
      q("UPDATE accounts SET lock_reason = 'CONFIRMED_FRAUD' WHERE id = $1", [c.accountId]),
    ).rejects.toThrow(/accounts_lock_reason_locked_check/);

    // A LOCKED account with no recorded reason (locked before the column) keeps blocking.
    const legacy = await customer('Hồ Văn Cũ', 'LOCKED');
    const legacyToken = await app.issuer.token('customer', { sub: legacy.sub });
    await request(app.url)
      .get('/v1/customers/me')
      .auth(legacyToken, { type: 'bearer' })
      .expect(403);

    // The note follows the reason rules; nothing else is accepted.
    for (const body of [
      { reason: 'CONFIRMED_FRAUD', note: '' },
      { reason: 'CONFIRMED_FRAUD', note: 7 },
      { reason: 'CONFIRMED_FRAUD', note: 'x'.repeat(201) },
      { reason: 'CONFIRMED_FRAUD', code: 'x' },
    ]) {
      await lockReq(b.accountId, body).expect(400);
    }
    await unlockReq(b.accountId, { reason: 'CUSTOMER_REQUEST', note: 'x' }).expect(400);
  });

  it('TC-M10-P4-01 (BL-473) a suspended customer reads exactly the allowlisted routes; every other customer route of the OpenAPI document answers 403 ACCOUNT_SUSPENDED', async () => {
    const a = await customer('Kiều Chỉ Đọc');
    await deposit(a.accountId, '250000').expect(201);
    await lockReq(a.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(200);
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

  it('TC-113-05 never leaks the lock reason or its fingerprint in outbox events or any customer response (BR-13, T14)', async () => {
    const a = await customer('Vũ Thanh Tùng');
    const b = await customer('Ngô Bảo Châu');
    await deposit(a.accountId, '1000000').expect(201);

    // BL-472: a blocking code with a free note; the note joins the reason in the audit fingerprint only.
    const secretReason = 'Nghi ngờ gian lận rửa tiền hồ sơ AML-998877';
    const secretFingerprint = fp(`SUSPICIOUS_ACTIVITY\n${secretReason}`);
    const lockRes = await lockReq(a.accountId, {
      reason: 'SUSPICIOUS_ACTIVITY',
      note: secretReason,
    }).expect(200);
    const [audited] = await q(
      "SELECT metadata FROM audit_log WHERE action = 'account.lock' AND target_id = $1",
      [a.accountId],
    );
    expect(audited.metadata).toEqual({ id: secretFingerprint, reason: 'SUSPICIOUS_ACTIVITY' });

    const [userRow] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [a.userId]);
    const revokedSec = Math.floor((userRow.sessions_revoked_at as Date).getTime() / 1000);
    const freshTokenA = await app.issuer.token('customer', { sub: a.sub, iat: revokedSec + 1 });

    // ML M10: while LOCKED the customer routes answer 403 ACCOUNT_SUSPENDED, but the BL-473 reads; none leaks.
    const rejectedTx = await transfer(a.accountId, b.accountId, '100000', freshTokenA).expect(403);
    const [{ id: transferId }] = await q(
      "SELECT id FROM transfers WHERE to_account_id = $1 AND type = 'DEPOSIT'",
      [a.accountId],
    );

    const listAccounts = await request(app.url)
      .get('/v1/accounts')
      .auth(freshTokenA, { type: 'bearer' })
      .expect(200);
    const getAccount = await request(app.url)
      .get(`/v1/accounts/${a.accountId}`)
      .auth(freshTokenA, { type: 'bearer' })
      .expect(200);
    const getTransactions = await request(app.url)
      .get(`/v1/accounts/${a.accountId}/transactions`)
      .auth(freshTokenA, { type: 'bearer' })
      .expect(200);
    const getTransfer = await request(app.url)
      .get(`/v1/transfers/${transferId as string}`)
      .auth(freshTokenA, { type: 'bearer' })
      .expect(403);
    for (const res of [rejectedTx, getTransfer]) {
      expect(res.body.errorCode).toBe(ErrorCode.ACCOUNT_SUSPENDED);
    }
    expect(getAccount.body).toMatchObject({ id: a.accountId, status: 'LOCKED' });
    const outboxRows = await q(
      "SELECT payload FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged'",
      [a.accountId],
    );

    const combinedPayloads = JSON.stringify({
      lockResponse: lockRes.body,
      outbox: outboxRows,
      rejectedTx: rejectedTx.body,
      listAccounts: listAccounts.body,
      getAccount: getAccount.body,
      getTransactions: getTransactions.body,
      getTransfer: getTransfer.body,
    });

    expect(combinedPayloads).not.toContain(secretReason);
    expect(combinedPayloads).not.toContain('AML-998877');
    expect(combinedPayloads).not.toContain(secretFingerprint);
    expect(combinedPayloads).not.toContain('OPERATOR_LOCK');
    expect(combinedPayloads).not.toContain('CONFIRMED_FRAUD');
    expect(combinedPayloads).not.toContain('SUSPICIOUS_ACTIVITY');
    expect(combinedPayloads).not.toContain('lock_reason');
  });

  it('TC-113-06 returns 404 for a non-existent account UUID and for the SYSTEM funding account without writing audit or outbox rows', async () => {
    const missingId = randomUUID();
    const beforeAudit = (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n;
    const beforeOutbox = (await q('SELECT count(*)::int AS n FROM outbox_events'))[0].n;

    for (const targetId of [missingId, FUNDING]) {
      await lockReq(targetId, { reason: 'CONFIRMED_FRAUD' }).expect(404);
      await unlockReq(targetId, { reason: 'CUSTOMER_REQUEST' }).expect(404);
    }

    const [fundingRow] = await q('SELECT status FROM accounts WHERE id = $1', [FUNDING]);
    expect(fundingRow.status).toBe('ACTIVE');

    const afterAudit = (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n;
    const afterOutbox = (await q('SELECT count(*)::int AS n FROM outbox_events'))[0].n;
    expect(afterAudit).toBe(beforeAudit);
    expect(afterOutbox).toBe(beforeOutbox);
  });

  it('TC-113-07 enforces @Roles("operator"): customer, auditor, and admin receive 403 FORBIDDEN; unauthenticated receives 401 UNAUTHENTICATED (BL-019)', async () => {
    const target = await customer('Hoàng Minh Đức');
    const beforeAudit = (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n;

    const refusals: [string, string, string][] = [];
    for (const role of ['customer', 'auditor', 'admin'] as const) {
      const token = await app.issuer.token(role, { sub: randomUUID() });
      const lockForbidden = await lockReq(
        target.accountId,
        { reason: 'CONFIRMED_FRAUD' },
        token,
      ).expect(403);
      expect(lockForbidden.body.errorCode).toBe(ErrorCode.FORBIDDEN);
      refusals.push([
        role,
        'POST /v1/operator/accounts/:id/lock',
        String(lockForbidden.headers['x-correlation-id']),
      ]);

      const unlockForbidden = await unlockReq(
        target.accountId,
        { reason: 'CUSTOMER_REQUEST' },
        token,
      ).expect(403);
      expect(unlockForbidden.body.errorCode).toBe(ErrorCode.FORBIDDEN);
      refusals.push([
        role,
        'POST /v1/operator/accounts/:id/unlock',
        String(unlockForbidden.headers['x-correlation-id']),
      ]);
    }
    // BL-132 / BL-019 (AC-8.1): the refusal of the auditor (and the others) is one DENIED row each.
    for (const [role, route, correlationId] of refusals) {
      expect(
        await q(
          'SELECT actor_role, action, outcome, target_type, target_id FROM audit_log WHERE correlation_id=$1',
          [correlationId],
        ),
      ).toEqual([
        {
          actor_role: role,
          action: 'access.denied',
          outcome: 'DENIED',
          target_type: 'route',
          target_id: route,
        },
      ]);
    }

    const unauthLock = await request(app.url)
      .post(`/v1/operator/accounts/${target.accountId}/lock`)
      .send({ reason: 'CONFIRMED_FRAUD' })
      .expect(401);
    expect(unauthLock.body.errorCode).toBe(ErrorCode.UNAUTHENTICATED);

    const unauthUnlock = await request(app.url)
      .post(`/v1/operator/accounts/${target.accountId}/unlock`)
      .send({ reason: 'CUSTOMER_REQUEST' })
      .expect(401);
    expect(unauthUnlock.body.errorCode).toBe(ErrorCode.UNAUTHENTICATED);

    const [acc] = await q('SELECT status FROM accounts WHERE id = $1', [target.accountId]);
    expect(acc.status).toBe('ACTIVE');
    const afterAudit = (await q('SELECT count(*)::int AS n FROM audit_log'))[0].n;
    // Only the 6 DENIED rows above; the 401s (no identity) and the account itself add nothing.
    expect(afterAudit).toBe(beforeAudit + refusals.length);
  });

  it('TC-113-08 validates :id and reason boundaries (400 on invalid inputs, 200 on 1..200 chars and SQL injection strings)', async () => {
    const target = await customer('Bùi Thị Lan');
    const beforeAudit = (
      await q('SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1', [target.accountId])
    )[0].n;

    for (const badId of ['not-a-uuid', '12345', `${target.accountId};DROP TABLE accounts`]) {
      await lockReq(badId, { reason: 'CONFIRMED_FRAUD' }).expect(400);
      await unlockReq(badId, { reason: 'CUSTOMER_REQUEST' }).expect(400);
    }

    for (const badBody of [
      {},
      { reason: '' },
      { reason: '    ' },
      { reason: 'A'.repeat(201) },
      { reason: 'Line1\nLine2' },
      { reason: 'Null\u0000char' },
      { reason: 12345 },
      { reason: 'CONFIRMED_FRAUD', status: 'ACTIVE' },
    ]) {
      await lockReq(target.accountId, badBody).expect(400);
      await unlockReq(target.accountId, badBody).expect(400);
    }

    const afterBadAudit = (
      await q('SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1', [target.accountId])
    )[0].n;
    expect(afterBadAudit).toBe(beforeAudit);

    // Valid boundaries: 1 character, 200 characters, and hostile SQL text
    await lockReq(target.accountId, { reason: 'X' }).expect(200);
    await unlockReq(target.accountId, { reason: 'Đ'.repeat(200) }).expect(200);
    await lockReq(target.accountId, {
      reason: "' OR 1=1; DROP TABLE accounts; --",
    }).expect(200);
  });

  it('TC-113-09 serializes 10 concurrent /lock requests under FOR UPDATE: all 10 return 200 LOCKED, exactly 1 AccountStatusChanged event and 10 audit rows are written', async () => {
    const target = await customer('Đỗ Quang Huy');

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => lockReq(target.accountId, { reason: 'CONFIRMED_FRAUD' })),
    );

    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: target.accountId,
        status: 'LOCKED',
      });
    }

    const outboxRows = await q(
      "SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'AccountStatusChanged'",
      [target.accountId],
    );
    expect(outboxRows[0].n).toBe(1);

    const auditRows = await q(
      'SELECT count(*)::int AS n FROM audit_log WHERE target_type = $1 AND target_id = $2 AND action = $3',
      ['account', target.accountId, LOCK_ACTION],
    );
    expect(auditRows[0].n).toBe(10);
  });

  it('TC-113-10 rolls back status, sessions_revoked_at, audit_log, and outbox_events when audit or outbox insert fails (BR-09 fail-closed)', async () => {
    const target = await customer('Phan Văn Khải');

    await q(
      "CREATE FUNCTION dbs113_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit insert failure'; END $$",
    );
    await q(
      'CREATE TRIGGER dbs113_fail_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION dbs113_fail_audit()',
    );
    try {
      const failAuditRes = await lockReq(target.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(
        500,
      );
      expect(failAuditRes.body.correlationId).toBeDefined();
      expect(JSON.stringify(failAuditRes.body)).not.toMatch(/audit insert failure|INSERT INTO/i);
    } finally {
      await q('DROP TRIGGER dbs113_fail_audit ON audit_log');
      await q('DROP FUNCTION dbs113_fail_audit()');
    }

    const [accAfterAuditFail] = await q('SELECT status FROM accounts WHERE id = $1', [
      target.accountId,
    ]);
    const [userAfterAuditFail] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      target.userId,
    ]);
    const outboxAfterAuditFail = await q(
      'SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id = $1',
      [target.accountId],
    );
    expect(accAfterAuditFail.status).toBe('ACTIVE');
    expect(userAfterAuditFail.sessions_revoked_at).toBeNull();
    expect(outboxAfterAuditFail[0].n).toBe(0);

    // Now test outbox failure rollback
    await q(
      "CREATE FUNCTION dbs113_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'outbox insert failure'; END $$",
    );
    await q(
      'CREATE TRIGGER dbs113_fail_outbox BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION dbs113_fail_outbox()',
    );
    try {
      const failOutboxRes = await lockReq(target.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(
        500,
      );
      expect(failOutboxRes.body.correlationId).toBeDefined();
      expect(JSON.stringify(failOutboxRes.body)).not.toMatch(/outbox insert failure|INSERT INTO/i);
    } finally {
      await q('DROP TRIGGER dbs113_fail_outbox ON outbox_events');
      await q('DROP FUNCTION dbs113_fail_outbox()');
    }

    const [accAfterOutboxFail] = await q('SELECT status FROM accounts WHERE id = $1', [
      target.accountId,
    ]);
    const [userAfterOutboxFail] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [
      target.userId,
    ]);
    const auditAfterOutboxFail = await q(
      'SELECT count(*)::int AS n FROM audit_log WHERE target_id = $1',
      [target.accountId],
    );
    expect(accAfterOutboxFail.status).toBe('ACTIVE');
    expect(userAfterOutboxFail.sessions_revoked_at).toBeNull();
    expect(auditAfterOutboxFail[0].n).toBe(0);

    // After trigger removal, lock succeeds cleanly
    await lockReq(target.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(200);
  });

  it('TC-113-11 maps lock_timeout to 503 SERVICE_TEMPORARILY_UNAVAILABLE with Retry-After and succeeds under least-privilege role dbs_api', async () => {
    const target = await customer('Trịnh Công Sơn');

    // (a) Hold a FOR UPDATE lock on the account row so /lock hits lock_timeout (250ms)
    const blocker = app.source.createQueryRunner();
    await blocker.connect();
    await blocker.startTransaction();
    try {
      await blocker.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE', [target.accountId]);
      const timeoutRes = await lockReq(target.accountId, { reason: 'CONFIRMED_FRAUD' }).expect(503);
      expect(timeoutRes.body.errorCode).toBe(ErrorCode.SERVICE_TEMPORARILY_UNAVAILABLE);
      expect(timeoutRes.headers['retry-after']).toBeDefined();
    } finally {
      await blocker.rollbackTransaction();
      await blocker.release();
    }

    // (b) Execute lock and unlock through an app connected as least-privilege role `dbs_api`
    const rolesSql = readFileSync(
      resolve(__dirname, '../../../infra/scripts/db-roles.sql'),
      'utf8',
    );
    await q(rolesSql);
    await q("ALTER ROLE dbs_api LOGIN PASSWORD 'dbs113-role-test'");
    const apiUrl = new URL(db.url);
    apiUrl.username = 'dbs_api';
    apiUrl.password = 'dbs113-role-test';

    const apiRoleApp = await startDepositApp(apiUrl.toString());
    try {
      const opToken = await apiRoleApp.issuer.token('operator', { sub: randomUUID() });
      const locked = await request(apiRoleApp.url)
        .post(`/v1/operator/accounts/${target.accountId}/lock`)
        .auth(opToken, { type: 'bearer' })
        .send({ reason: 'CONFIRMED_FRAUD' })
        .expect(200);
      expect(locked.body.status).toBe('LOCKED');

      // BL-468: the attempt line is written with dbs_api's own grants (SELECT and INSERT on audit_log).
      const [rev] = await q('SELECT sessions_revoked_at FROM users WHERE id = $1', [target.userId]);
      const iat = Math.floor((rev.sessions_revoked_at as Date).getTime() / 1000) + 1;
      const custToken = await apiRoleApp.issuer.token('customer', { sub: target.sub, iat });
      await request(apiRoleApp.url)
        .post('/v1/accounts')
        .auth(custToken, { type: 'bearer' })
        .send({ type: 'CHECKING' })
        .expect(403);
      expect(
        await q(
          "SELECT target_id FROM audit_log WHERE action = 'customer.suspended_attempt' AND actor_user_id = $1",
          [target.userId],
        ),
      ).toEqual([{ target_id: 'POST /v1/accounts' }]);

      // BL-472: a second lock replaces the reason, the unlock clears it, both with dbs_api's column grant.
      await request(apiRoleApp.url)
        .post(`/v1/operator/accounts/${target.accountId}/lock`)
        .auth(opToken, { type: 'bearer' })
        .send({ reason: 'CUSTOMER_REQUEST', note: 'Khách gọi tổng đài' })
        .expect(200);
      const reasonOf = async () =>
        (await q('SELECT lock_reason FROM accounts WHERE id = $1', [target.accountId]))[0]
          .lock_reason as string | null;
      expect(await reasonOf()).toBe('CUSTOMER_REQUEST');
      const unlocked = await request(apiRoleApp.url)
        .post(`/v1/operator/accounts/${target.accountId}/unlock`)
        .auth(opToken, { type: 'bearer' })
        .send({ reason: 'CUSTOMER_REQUEST' })
        .expect(200);
      expect(unlocked.body.status).toBe('ACTIVE');
      expect(await reasonOf()).toBeNull();
    } finally {
      await apiRoleApp.close();
    }
  });

  it('TC-113-13 documents POST /v1/operator/accounts/{id}/lock and /unlock in OpenAPI without balance', () => {
    const doc = SwaggerModule.createDocument(
      app.app,
      new DocumentBuilder()
        .addBearerAuth({ type: 'http', scheme: 'bearer' }, 'access-token')
        .build(),
    );

    for (const pathKey of [
      '/v1/operator/accounts/{id}/lock',
      '/v1/operator/accounts/{id}/unlock',
    ]) {
      const route = doc.paths[pathKey]?.post;
      expect(route).toBeDefined();
      expect(route!.security).toContainEqual({ 'access-token': [] });
      expect(
        (route!.parameters as { name: string; in: string; required: boolean }[]).map(p => [
          p.name,
          p.in,
          p.required,
        ]),
      ).toContainEqual(['id', 'path', true]);
      for (const status of ['200', '400', '401', '403', '404', '500', '503']) {
        expect(route!.responses[status]).toBeDefined();
      }
    }

    expect(JSON.stringify(doc.components?.schemas?.OperatorAccountStatusResponseDto)).not.toMatch(
      /balance/i,
    );
  });
});
