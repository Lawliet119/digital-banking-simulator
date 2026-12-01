import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { SAMPLE_TRANSACTION_PIN, sampleSignUp } from '../../src/common/id-card/id-card-sample';

/**
 * ADR-18: the transaction PIN, with enforcement ON (every other suite runs the fixture with it off).
 * A wrong PIN is checked in its own committed transaction before the transfer: no REJECTED transfer
 * row, the Idempotency-Key stays unspent, the failure count and the lock survive; five wrong in a
 * row lock transfers for 15 minutes; a right one clears the count; the PIN is written nowhere.
 */
type Customer = { token: string; sub: string; accountId: string; customerId: string };

describe('ADR-18 transaction PIN (enforced)', () => {
  let db: TempDatabase;
  let app: DepositApp;
  let operator: string;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const post = (path: string, token: string, body: object, key: string | null = randomUUID()) => {
    const req = request(app.url).post(path).auth(token, { type: 'bearer' });
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  async function customer(name: string, deposit = '0', pin = SAMPLE_TRANSACTION_PIN) {
    const sub = randomUUID();
    const token = await app.issuer.token('customer', { sub });
    const profile = await post('/v1/customers/me', token, sampleSignUp(name, {}, pin), null).expect(
      200,
    );
    const opened = await post('/v1/accounts', token, { type: 'CHECKING' }, null).expect(201);
    if (deposit !== '0')
      await post('/v1/operator/deposits', operator, {
        toAccountId: opened.body.id,
        amount: deposit,
      }).expect(201);
    return { token, sub, accountId: opened.body.id, customerId: profile.body.id } as Customer;
  }
  const send = (
    from: Customer,
    to: Customer,
    pin: unknown,
    key: string | null = randomUUID(),
    extra: object = {},
  ) =>
    post(
      '/v1/transfers',
      from.token,
      {
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount: '1000',
        ...(pin === undefined ? {} : { transactionPin: pin }),
        ...extra,
      },
      key,
    );
  const count = async (sql: string, args: unknown[] = []) =>
    Number(((await q(sql, args)) as { n: string }[])[0].n);
  const state = async (c: Customer) =>
    (
      (await q(
        'SELECT pin_failed_attempts AS failed, pin_locked_until IS NOT NULL AS locked FROM customers WHERE id=$1',
        [c.customerId],
      )) as { failed: number; locked: boolean }[]
    )[0];

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { pinEnforced: true });
    operator = await app.issuer.token('operator', { sub: randomUUID() });
  }, 120000);
  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });

  it('stores only a keyed hash of the PIN; the profile says a PIN exists and never the PIN', async () => {
    const a = await customer('Nguoi Gui Mot', '0', '482915');
    const b = await customer('Nguoi Gui Hai', '0', '482915');
    const rows = (await q(
      "SELECT id, encode(pin_hash, 'hex') AS hash, row_to_json(c)::text AS json FROM customers c WHERE id = ANY($1)",
      [[a.customerId, b.customerId]],
    )) as { id: string; hash: string; json: string }[];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.json).not.toContain('482915');
    }
    // The user id is part of the hash: the same PIN of two customers differs.
    expect(rows[0].hash).not.toBe(rows[1].hash);
    const profile = await request(app.url)
      .get('/v1/customers/me')
      .auth(a.token, { type: 'bearer' })
      .expect(200);
    expect(profile.body.hasTransactionPin).toBe(true);
    expect(JSON.stringify(profile.body)).not.toContain('482915');
  });

  it('a missing PIN is 422 TRANSACTION_PIN_REQUIRED and changes nothing', async () => {
    const a = await customer('Thieu Pin A', '100000'),
      b = await customer('Thieu Pin B');
    const transfersBefore = await count('SELECT count(*) AS n FROM transfers');
    const res = await send(a, b, undefined, randomUUID()).expect(422);
    expect(res.body.errorCode).toBe('TRANSACTION_PIN_REQUIRED');
    expect(await count('SELECT count(*) AS n FROM transfers')).toBe(transfersBefore);
  });

  it('a wrong PIN creates no transfer, spends no key, counts down; the same key then succeeds', async () => {
    const a = await customer('Sai Pin A', '100000'),
      b = await customer('Sai Pin B');
    const key = randomUUID();
    const transfersBefore = await count('SELECT count(*) AS n FROM transfers');
    const keysBefore = await count('SELECT count(*) AS n FROM idempotency_keys');

    for (const left of [4, 3]) {
      const wrong = await send(a, b, '000111', key).expect(422);
      expect(wrong.body).toMatchObject({
        errorCode: 'TRANSACTION_PIN_INVALID',
        attemptsLeft: left,
      });
    }
    expect(await count('SELECT count(*) AS n FROM transfers')).toBe(transfersBefore);
    expect(await count('SELECT count(*) AS n FROM idempotency_keys')).toBe(keysBefore);
    expect((await state(a)).failed).toBe(2);

    // The right PIN with the SAME key: the key was never spent, so it completes now.
    const ok = await send(a, b, SAMPLE_TRANSACTION_PIN, key).expect(201);
    expect(ok.body.status).toBe('COMPLETED');
    expect((await state(a)).failed).toBe(0);
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });

  it('five wrong PINs in a row lock transfers; even the right PIN is refused until the lock ends', async () => {
    const a = await customer('Khoa Pin A', '100000'),
      b = await customer('Khoa Pin B');
    for (let i = 0; i < 4; i++) {
      const wrong = await send(a, b, '000111').expect(422);
      expect(wrong.body.errorCode).toBe('TRANSACTION_PIN_INVALID');
    }
    const locking = await send(a, b, '000111').expect(422);
    expect(locking.body.errorCode).toBe('TRANSACTION_PIN_LOCKED');
    expect(locking.body.retryAfterSeconds).toBeGreaterThan(14 * 60);
    expect((await state(a)).locked).toBe(true);

    const refused = await send(a, b, SAMPLE_TRANSACTION_PIN).expect(422);
    expect(refused.body.errorCode).toBe('TRANSACTION_PIN_LOCKED');
    expect(
      await count('SELECT count(*) AS n FROM transfers WHERE from_account_id=$1', [a.accountId]),
    ).toBe(0);

    // Reading is not locked.
    await request(app.url)
      .get(`/v1/accounts/${a.accountId}`)
      .auth(a.token, { type: 'bearer' })
      .expect(200);

    // The lock ends by itself (DB clock): move it into the past.
    await q(
      "UPDATE customers SET pin_locked_until = clock_timestamp() - interval '1 second' WHERE id=$1",
      [a.customerId],
    );
    await send(a, b, SAMPLE_TRANSACTION_PIN).expect(201);
    expect((await state(a)).failed).toBe(0);
  });

  it('a right PIN clears the failure count', async () => {
    const a = await customer('Xoa Dem A', '100000'),
      b = await customer('Xoa Dem B');
    for (let i = 0; i < 3; i++) await send(a, b, '000111').expect(422);
    expect((await state(a)).failed).toBe(3);
    await send(a, b, SAMPLE_TRANSACTION_PIN).expect(201);
    expect((await state(a)).failed).toBe(0);
    // Four more wrong ones do not lock: the count started again from zero.
    for (let i = 0; i < 4; i++) {
      const wrong = await send(a, b, '000111').expect(422);
      expect(wrong.body.errorCode).toBe('TRANSACTION_PIN_INVALID');
    }
  });

  it('twenty parallel wrong guesses are judged one by one: exactly five count, then the lock', async () => {
    const a = await customer('Song Song A', '100000'),
      b = await customer('Song Song B');
    const results = await Promise.all(Array.from({ length: 20 }, () => send(a, b, '000111')));
    const codes = results.map(r => r.body.errorCode as string);
    expect(codes.filter(c => c === 'TRANSACTION_PIN_INVALID')).toHaveLength(4);
    expect(codes.filter(c => c === 'TRANSACTION_PIN_LOCKED')).toHaveLength(16);
    expect(results.every(r => r.status === 422)).toBe(true);
    expect(
      await count('SELECT count(*) AS n FROM transfers WHERE from_account_id=$1', [a.accountId]),
    ).toBe(0);
  });

  it('audits wrong tries and the lock without the PIN; the PIN is in no audit row or response', async () => {
    const a = await customer('Nhat Ky A', '100000'),
      b = await customer('Nhat Ky B');
    for (let i = 0; i < 5; i++) await send(a, b, '987600').expect(422);
    const rows = (await q(
      "SELECT action, outcome, metadata::text AS metadata FROM audit_log WHERE action LIKE 'transaction_pin.%' AND target_id=$1 ORDER BY id",
      [a.customerId],
    )) as { action: string; outcome: string; metadata: string }[];
    expect(rows.map(r => r.action)).toEqual([
      'transaction_pin.rejected',
      'transaction_pin.rejected',
      'transaction_pin.rejected',
      'transaction_pin.rejected',
      'transaction_pin.locked',
    ]);
    expect(rows.every(r => r.outcome === 'REJECTED')).toBe(true);
    const everything =
      JSON.stringify(await q('SELECT row_to_json(t)::text FROM audit_log t')) +
      JSON.stringify(await q('SELECT row_to_json(t)::text FROM idempotency_keys t'));
    expect(everything).not.toContain('987600');
    expect(everything).not.toContain(SAMPLE_TRANSACTION_PIN);
  });

  it('the PIN is not part of the request fingerprint: a replay needs no PIN change, a new body is refused', async () => {
    const a = await customer('Dau Van Tay A', '100000'),
      b = await customer('Dau Van Tay B');
    const key = randomUUID();
    const first = await send(a, b, SAMPLE_TRANSACTION_PIN, key).expect(201);
    const replay = await send(a, b, SAMPLE_TRANSACTION_PIN, key).expect(201);
    expect(replay.body).toEqual(first.body);
    const other = await post(
      '/v1/transfers',
      a.token,
      {
        fromAccountId: a.accountId,
        toAccountId: b.accountId,
        amount: '2000',
        transactionPin: SAMPLE_TRANSACTION_PIN,
      },
      key,
    ).expect(422);
    expect(other.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(
      await count('SELECT count(*) AS n FROM transfers WHERE from_account_id=$1', [a.accountId]),
    ).toBe(1);
  });

  it('a customer without a PIN (a profile from before ADR-18) gets TRANSACTION_PIN_NOT_SET', async () => {
    const a = await customer('Khong Pin A', '100000'),
      b = await customer('Khong Pin B');
    await q('UPDATE customers SET pin_hash = NULL WHERE id=$1', [a.customerId]);
    const res = await send(a, b, SAMPLE_TRANSACTION_PIN).expect(422);
    expect(res.body.errorCode).toBe('TRANSACTION_PIN_NOT_SET');
  });

  it('the transfer note is stored for a normal transfer and seen by both parties; never in events or audit', async () => {
    const a = await customer('Noi Dung A', '100000'),
      b = await customer('Noi Dung B');
    const note = 'NGUYEN VAN A chuyen tien thue nha thang 12';
    const done = await send(a, b, SAMPLE_TRANSACTION_PIN, randomUUID(), { message: note }).expect(
      201,
    );
    for (const [who, expected] of [
      [a, 'DEBIT'],
      [b, 'CREDIT'],
    ] as const) {
      const history = await request(app.url)
        .get(`/v1/accounts/${who.accountId}/transactions`)
        .auth(who.token, { type: 'bearer' })
        .expect(200);
      const item = history.body.items.find(
        (i: { transferId: string }) => i.transferId === done.body.transferId,
      );
      expect(item).toMatchObject({ direction: expected, note });
    }
    const status = await request(app.url)
      .get(`/v1/transfers/${done.body.transferId}`)
      .auth(b.token, { type: 'bearer' })
      .expect(200);
    expect(status.body.note).toBe(note);
    const leaks =
      JSON.stringify(await q('SELECT row_to_json(t)::text FROM audit_log t')) +
      JSON.stringify(await q('SELECT row_to_json(t)::text FROM outbox_events t'));
    expect(leaks).not.toContain('thue nha');
    // A transfer without a note shows null.
    const plain = await send(a, b, SAMPLE_TRANSACTION_PIN).expect(201);
    const history = await request(app.url)
      .get(`/v1/accounts/${a.accountId}/transactions`)
      .auth(a.token, { type: 'bearer' })
      .expect(200);
    expect(
      history.body.items.find((i: { transferId: string }) => i.transferId === plain.body.transferId)
        .note,
    ).toBeNull();
  });
});
