import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { RecordingMailer } from '../support/recording-mailer';
import { checkLedgerInvariants } from '../support/invariants';
import { SAMPLE_TRANSACTION_PIN, sampleSignUp } from '../../src/common/id-card/id-card-sample';
import { fundAccount } from '../support/fund';

/**
 * ADR-27: a transfer above 10,000,000 VND needs a one-time code sent by email, on top of the PIN. The
 * code belongs to one request (customer, Idempotency-Key, body), is stored only as a keyed hash, and
 * a request without a good code moves no money and spends no key.
 */
type Customer = { token: string; sub: string; userId: string; accountId: string };

const BIG = '10000001';

describe('ADR-27 email OTP for transfers above the threshold', () => {
  let db: TempDatabase;
  let app: DepositApp;
  const mailer = new RecordingMailer();
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;
  const post = (path: string, token: string, body: object, key: string | null = randomUUID()) => {
    const req = request(app.url).post(path).auth(token, { type: 'bearer' });
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };

  async function customer(deposit = '0'): Promise<Customer> {
    const sub = randomUUID();
    const token = await app.issuer.token('customer', { sub });
    await post(
      '/v1/customers/me',
      token,
      sampleSignUp('Nguyen Minh Anh', {}, SAMPLE_TRANSACTION_PIN),
      null,
    ).expect(200);
    const account = await post('/v1/accounts', token, { type: 'CHECKING' }).expect(201);
    const accountId = account.body.id as string;
    if (deposit !== '0') await fundAccount(app, accountId, deposit);
    const [user] = await q<{ id: string }>('SELECT id FROM users WHERE cognito_sub=$1', [sub]);
    return { token, sub, userId: user.id, accountId };
  }

  const transfer = (
    from: Customer,
    to: Customer,
    amount: string,
    key: string,
    otp?: string,
    pin: string = SAMPLE_TRANSACTION_PIN,
  ) =>
    post(
      '/v1/transfers',
      from.token,
      {
        fromAccountId: from.accountId,
        toAccountId: to.accountId,
        amount,
        transactionPin: pin,
        ...(otp === undefined ? {} : { transactionOtp: otp }),
      },
      key,
    );

  const mailsTo = (c: Customer) => mailer.sent.filter(m => m.to === `${c.sub}@local.test`);
  const codeOf = (c: Customer) => {
    const last = mailsTo(c).at(-1);
    const code = last?.text.match(/\b\d{6}\b/)?.[0];
    if (!code) throw new Error('No code was mailed');
    return code;
  };
  const wrong = (code: string) => (code === '000001' ? '000002' : '000001');
  const balance = async (c: Customer) =>
    (
      await q<{ balance: string }>('SELECT balance::text FROM accounts WHERE id=$1', [c.accountId])
    )[0].balance;
  const transfersFrom = async (c: Customer) =>
    Number(
      (
        await q<{ n: string }>('SELECT count(*) AS n FROM transfers WHERE from_account_id=$1', [
          c.accountId,
        ])
      )[0].n,
    );
  const age = (c: Customer, seconds: number) =>
    q(
      `UPDATE transfer_otps SET created_at = created_at - make_interval(secs => $2),
         expires_at = expires_at - make_interval(secs => $2) WHERE user_id = $1`,
      [c.userId, seconds],
    );

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, {
      pinEnforced: true,
      otpAbove: 10_000_000n,
      otpDailyAbove: 20_000_000n,
      mailer,
    });
  }, 120000);
  afterAll(async () => {
    await app?.close();
    await db?.drop();
  });
  afterEach(() => {
    mailer.failing = false;
  });

  it('sends nothing for a transfer of exactly the threshold', async () => {
    const from = await customer('20000000');
    const to = await customer();
    await transfer(from, to, '10000000', randomUUID()).expect(201);
    expect(mailsTo(from)).toHaveLength(0);
  });

  it('above the threshold mails a code and moves nothing until the code comes back', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();

    const asked = await transfer(from, to, BIG, key).expect(422);
    expect(asked.body).toMatchObject({
      errorCode: 'TRANSACTION_OTP_REQUIRED',
      expiresInSeconds: 300,
      resendAfterSeconds: 60,
      sentTo: `${from.sub[0]}***@local.test`,
    });
    expect(mailsTo(from)).toHaveLength(1);
    expect(mailsTo(from)[0].text).toContain('10.000.001');
    expect(await transfersFrom(from)).toBe(0);
    expect(await balance(from)).toBe('20000000');
    expect(await q('SELECT 1 FROM idempotency_keys WHERE idem_key=$1', [key])).toHaveLength(0);

    const code = codeOf(from);
    const done = await transfer(from, to, BIG, key, code).expect(201);
    expect(await balance(from)).toBe('9999999');

    // The key is spent: a retry of the finished request answers again, with no code and no new mail.
    const again = await transfer(from, to, BIG, key).expect(201);
    expect(again.body.transferId).toBe(done.body.transferId);
    expect(await transfersFrom(from)).toBe(1);
    expect(mailsTo(from)).toHaveLength(1);
  });

  it('counts wrong codes, and the fifth kills the code', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();
    await transfer(from, to, BIG, key).expect(422);
    const code = codeOf(from);

    for (const attemptsLeft of [4, 3, 2, 1]) {
      const res = await transfer(from, to, BIG, key, wrong(code)).expect(422);
      expect(res.body).toMatchObject({ errorCode: 'TRANSACTION_OTP_INVALID', attemptsLeft });
    }
    const fifth = await transfer(from, to, BIG, key, wrong(code)).expect(422);
    expect(fifth.body.errorCode).toBe('TRANSACTION_OTP_EXPIRED');
    const right = await transfer(from, to, BIG, key, code).expect(422);
    expect(right.body.errorCode).toBe('TRANSACTION_OTP_EXPIRED');
    expect(await transfersFrom(from)).toBe(0);
  });

  it('judges parallel guesses one at a time', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();
    await transfer(from, to, BIG, key).expect(422);
    const code = codeOf(from);
    const answers = await Promise.all(
      Array.from({ length: 12 }, () => transfer(from, to, BIG, key, wrong(code))),
    );
    const codes = answers.map(a => a.body.errorCode as string);
    expect(codes.filter(c => c === 'TRANSACTION_OTP_INVALID')).toHaveLength(4);
    expect(codes.filter(c => c === 'TRANSACTION_OTP_EXPIRED')).toHaveLength(8);
    expect(await transfersFrom(from)).toBe(0);
  });

  it('a code only works for the request it was mailed for', async () => {
    const from = await customer('40000000');
    const to = await customer();
    const other = await customer();
    const key = randomUUID();
    await transfer(from, to, BIG, key).expect(422);
    const code = codeOf(from);

    // Bigger amount, other destination, other key: none of them accepts this code.
    for (const [dest, amount, idem] of [
      [to, '30000000', key],
      [other, BIG, key],
      [to, BIG, randomUUID()],
    ] as const) {
      const res = await transfer(from, dest, amount, idem, code).expect(422);
      expect(res.body.errorCode).toBe('TRANSACTION_OTP_EXPIRED');
    }
    expect(await transfersFrom(from)).toBe(0);
    await transfer(from, to, BIG, key, code).expect(201);
  });

  it('a key spent on a small transfer cannot carry a big one', async () => {
    const from = await customer('40000000');
    const to = await customer();
    const key = randomUUID();
    await transfer(from, to, '1000', key).expect(201);
    const res = await transfer(from, to, '30000000', key).expect(422);
    expect(['TRANSACTION_OTP_REQUIRED', 'IDEMPOTENCY_KEY_REUSED']).toContain(res.body.errorCode);
    expect(await transfersFrom(from)).toBe(1);
  });

  it('expires after five minutes; asking again mails a new code', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();
    await transfer(from, to, BIG, key).expect(422);
    const old = codeOf(from);
    await age(from, 301);

    const expired = await transfer(from, to, BIG, key, old).expect(422);
    expect(expired.body.errorCode).toBe('TRANSACTION_OTP_EXPIRED');
    await transfer(from, to, BIG, key).expect(422);
    expect(mailsTo(from)).toHaveLength(2);
    await transfer(from, to, BIG, key, codeOf(from)).expect(201);
  });

  it('does not mail again within a minute; after it the new code replaces the old one', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();
    await transfer(from, to, BIG, key).expect(422);
    const first = codeOf(from);
    const soon = await transfer(from, to, BIG, key).expect(422);
    expect(soon.body.errorCode).toBe('TRANSACTION_OTP_REQUIRED');
    expect(soon.body.resendAfterSeconds).toBeGreaterThan(0);
    expect(soon.body.resendAfterSeconds).toBeLessThanOrEqual(60);
    expect(mailsTo(from)).toHaveLength(1);

    await age(from, 61);
    await transfer(from, to, BIG, key).expect(422);
    expect(mailsTo(from)).toHaveLength(2);
    const second = codeOf(from);
    if (second !== first) {
      const res = await transfer(from, to, BIG, key, first).expect(422);
      expect(res.body.errorCode).toBe('TRANSACTION_OTP_INVALID');
    }
    await transfer(from, to, BIG, key, second).expect(201);
  });

  it('mails at most five codes in fifteen minutes', async () => {
    const from = await customer('20000000');
    const to = await customer();
    for (let i = 0; i < 5; i++) await transfer(from, to, BIG, randomUUID()).expect(422);
    const sixth = await transfer(from, to, BIG, randomUUID()).expect(422);
    expect(sixth.body.errorCode).toBe('TRANSACTION_OTP_LIMITED');
    expect(sixth.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(mailsTo(from)).toHaveLength(5);
  });

  it('mails nothing when the PIN is wrong', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const res = await transfer(from, to, BIG, randomUUID(), undefined, '135790').expect(422);
    expect(res.body.errorCode).toBe('TRANSACTION_PIN_INVALID');
    expect(mailsTo(from)).toHaveLength(0);
  });

  it('refuses the transfer when the mail cannot be sent, and lets the next try mail at once', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();
    mailer.failing = true;
    await transfer(from, to, BIG, key).expect(503);
    expect(await transfersFrom(from)).toBe(0);

    mailer.failing = false;
    await transfer(from, to, BIG, key).expect(422);
    expect(mailsTo(from)).toHaveLength(1);
    await transfer(from, to, BIG, key, codeOf(from)).expect(201);
  });

  it('writes the code nowhere in readable form', async () => {
    const from = await customer('20000000');
    const to = await customer();
    const key = randomUUID();
    await transfer(from, to, BIG, key).expect(422);
    const code = codeOf(from);
    await transfer(from, to, BIG, key, wrong(code)).expect(422);
    await transfer(from, to, BIG, key, code).expect(201);

    const rows = await q<{ code_hash: Buffer }>(
      'SELECT code_hash FROM transfer_otps WHERE user_id=$1',
      [from.userId],
    );
    expect(rows.every(r => r.code_hash.length === 32)).toBe(true);
    const audit = await q<{ action: string; row: string }>(
      `SELECT action, a::text AS row FROM audit_log a WHERE actor_user_id=$1`,
      [from.userId],
    );
    expect(audit.map(a => a.action)).toEqual(
      expect.arrayContaining(['transfer_otp.issued', 'transfer_otp.rejected']),
    );
    const stored = await q<{ row: string }>(
      'SELECT k::text AS row FROM idempotency_keys k WHERE idem_key=$1',
      [key],
    );
    for (const { row } of [...audit, ...stored]) {
      expect(row).not.toMatch(new RegExp(`(?<![0-9a-f-])${code}(?![0-9a-f-])`));
    }
  });

  async function secondAccount(c: Customer, deposit: string): Promise<Customer> {
    const account = await post('/v1/accounts', c.token, { type: 'SAVINGS' }).expect(201);
    const accountId = account.body.id as string;
    await fundAccount(app, accountId, deposit);
    return { ...c, accountId };
  }

  it("asks once the day's total would pass twenty million, so splitting does not help", async () => {
    const from = await customer('30000000');
    const to = await customer();
    for (const amount of ['9000000', '9000000', '2000000'])
      await transfer(from, to, amount, randomUUID()).expect(201);
    expect(mailsTo(from)).toHaveLength(0); // exactly 20,000,000 is still free

    const key = randomUUID();
    const asked = await transfer(from, to, '1000', key).expect(422);
    expect(asked.body.errorCode).toBe('TRANSACTION_OTP_REQUIRED');
    expect(await balance(from)).toBe('10000000');
    await transfer(from, to, '1000', key, codeOf(from)).expect(201);
  });

  it('adds up all the accounts of the customer', async () => {
    const from = await customer('20000000');
    const savings = await secondAccount(from, '20000000');
    const to = await customer();
    await transfer(from, to, '9000000', randomUUID()).expect(201);
    await transfer(from, to, '9000000', randomUUID()).expect(201);
    const res = await transfer(savings, to, '5000000', randomUUID()).expect(422);
    expect(res.body.errorCode).toBe('TRANSACTION_OTP_REQUIRED');
  });

  it('cannot be passed by sending in parallel, from one account or two', async () => {
    for (let round = 0; round < 5; round++) {
      const from = await customer('40000000');
      const savings = await secondAccount(from, '40000000');
      const to = await customer();
      const keys = Array.from({ length: 6 }, () => randomUUID());
      const answers = await Promise.all(
        keys.map((key, i) => transfer(i % 2 ? savings : from, to, '9000000', key)),
      );
      expect(answers.filter(a => a.status === 201)).toHaveLength(2);
      const refused = answers.filter(a => a.status !== 201);
      expect(refused.map(a => a.body.errorCode as string)).toEqual(
        Array(4).fill('TRANSACTION_OTP_REQUIRED'),
      );
      expect((await transfersFrom(from)) + (await transfersFrom(savings))).toBe(2);
      expect(
        await q('SELECT 1 FROM idempotency_keys WHERE user_id=$1', [from.userId]),
      ).toHaveLength(2);
    }
  });

  it('lets only one of two accounts take the last of the free total when both send at once', async () => {
    const from = await customer('30000000');
    const savings = await secondAccount(from, '30000000');
    // Two destinations: with a shared one its row lock would already line the two transfers up.
    const [first, second] = [await customer(), await customer()];
    await transfer(from, first, '10000000', randomUUID()).expect(201);
    await transfer(from, first, '2000000', randomUUID()).expect(201);

    // Hold both source rows until both requests have passed the first look and wait for them.
    await q('BEGIN');
    let pending: Promise<request.Response[]>;
    try {
      await q('SELECT 1 FROM accounts WHERE id = ANY($1::uuid[]) FOR UPDATE', [
        [from.accountId, savings.accountId],
      ]);
      pending = Promise.all([
        transfer(from, first, '5000000', randomUUID()).then(r => r),
        transfer(savings, second, '5000000', randomUUID()).then(r => r),
      ]);
      for (let i = 0; i < 200; i++) {
        const [{ n }] = await q<{ n: string }>(
          'SELECT count(*) AS n FROM pg_locks WHERE NOT granted',
        );
        if (Number(n) >= 2) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    } finally {
      await q('COMMIT');
    }
    const answers = await pending;
    expect(answers.map(a => a.status).sort()).toEqual([201, 422]);
    expect(answers.find(a => a.status === 422)!.body.errorCode).toBe('TRANSACTION_OTP_REQUIRED');
  });

  it('replays a finished small transfer without a code after the total has passed', async () => {
    const from = await customer('30000000');
    const to = await customer();
    const key = randomUUID();
    const first = await transfer(from, to, '9000000', key).expect(201);
    await transfer(from, to, '9000000', randomUUID()).expect(201);
    await transfer(from, to, '2000000', randomUUID()).expect(201);
    await transfer(from, to, '1000', randomUUID()).expect(422);
    const again = await transfer(from, to, '9000000', key).expect(201);
    expect(again.body.transferId).toBe(first.body.transferId);
  });

  it('starts the total again on the next day', async () => {
    const from = await customer('40000000');
    const to = await customer();
    await transfer(from, to, '10000000', randomUUID()).expect(201);
    await transfer(from, to, '10000000', randomUUID()).expect(201);
    await q('UPDATE accounts SET sent_day = sent_day - 1 WHERE id = $1', [from.accountId]);
    await transfer(from, to, '10000000', randomUUID()).expect(201);
  });

  it('keeps the ledger balanced', async () => {
    await checkLedgerInvariants(db.runner);
  });
});
