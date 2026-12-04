import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { sampleSignUp } from '../../src/common/id-card/id-card-sample';
import { REJECT_REASONS } from '../../src/common/errors/reject-reason';

/**
 * ADR-17 UI: the "Quỹ" menu reads donation accounts. Any customer may read them; donor names are
 * masked, no donor account or balance leaks, a non-donation account is a 404. The flag also shows
 * on the lookup, the owner's account and the operator search.
 */
type Customer = { token: string; accountId: string };

describe('funds API (ADR-17 UI)', () => {
  let db: TempDatabase;
  let app: DepositApp;
  let operator: string;
  const post = (path: string, token: string, body: object, key: string | null = randomUUID()) => {
    const req = request(app.url).post(path).auth(token, { type: 'bearer' });
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };
  const get = (path: string, token: string) =>
    request(app.url).get(path).auth(token, { type: 'bearer' });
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
  const transfer = (from: Customer, to: Customer, amount: string) =>
    post('/v1/transfers', from.token, {
      fromAccountId: from.accountId,
      toAccountId: to.accountId,
      amount,
    });

  beforeEach(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url);
    operator = await app.issuer.token('operator', { sub: randomUUID() });
  }, 120000);
  afterEach(async () => {
    await app?.close();
    await db?.drop();
  });

  it('lists donation accounts with their totals and shows one with masked donors', async () => {
    const donor = await customer('Nguyen Thi Minh Anh', '1000000'),
      other = await customer('Tran Ha', '1000000'),
      fund = await customer('Quy Tu Thien Mau'),
      relief = await customer('Diem Cuu Tro Mau'),
      plain = await customer('Tai Khoan Thuong');
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
      operator,
      {
        reason: 'Quy tu thien',
      },
      null,
    ).expect(200);
    await transfer(donor, fund, '200000').expect(201);
    await transfer(other, fund, '50000').expect(201);
    await db.runner.query('SELECT * FROM settle_pending_credits($1::uuid, 100)', [fund.accountId]);
    await transfer(fund, relief, '100000').expect(201);
    await transfer(donor, plain, '1000').expect(201);

    const list = await get('/v1/funds', other.token).expect(200);
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.body).toEqual({
      items: [
        {
          id: fund.accountId,
          accountNumber: expect.stringMatching(/^[0-9]{12}$/),
          name: 'Quy Tu Thien Mau',
          totalReceived: '250000',
          donations: 2,
          lastMinute: 2,
          opensAt: null,
          availableAt: null,
        },
      ],
    });

    const detail = await get(`/v1/funds/${fund.accountId}`, other.token).expect(200);
    expect(detail.body).toMatchObject({
      id: fund.accountId,
      name: 'Quy Tu Thien Mau',
      totalReceived: '250000',
      donations: 2,
      balance: '150000',
    });
    expect(detail.body.perMinute).toHaveLength(30);
    expect(detail.body.perMinute.at(-1).donations).toBe(2);
    expect(
      detail.body.recent.map((r: { donor: string; amount: string }) => [r.donor, r.amount]),
    ).toEqual([
      ['Tran ••• Ha', '50000'],
      ['Nguyen ••• Anh', '200000'],
    ]);
    expect(detail.body.payments).toEqual([
      { recipient: 'Diem Cuu Tro Mau', amount: '100000', at: expect.any(String) },
    ]);
    // Nothing about the donors' accounts or balances leaves the API.
    const text = JSON.stringify(detail.body);
    expect(text).not.toContain(donor.accountId);
    expect(text).not.toContain('Minh');

    await get(`/v1/funds/${plain.accountId}`, other.token).expect(404);
    await get(`/v1/funds/${randomUUID()}`, other.token).expect(404);
    await get('/v1/funds/not-a-uuid', other.token).expect(400);
    await get('/v1/funds', operator).expect(403);
  });

  it('a donor may leave a message and hide their name; replays and other destinations', async () => {
    const donor = await customer('Le Van Tam', '1000000'),
      fund = await customer('Quy Loi Nhan Mau'),
      plain = await customer('Nguoi Nhan Thuong');
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
      operator,
      { reason: 'Quy tu thien' },
      null,
    ).expect(200);
    const donate = (extra: object, key = randomUUID()) =>
      post(
        '/v1/transfers',
        donor.token,
        { fromAccountId: donor.accountId, toAccountId: fund.accountId, amount: '1000', ...extra },
        key,
      );
    const key = randomUUID();
    await donate({ message: '  Ủng hộ đồng bào  ' }, key).expect(201);
    // Same key, same request: the stored answer. Same key, another message: a different request.
    await donate({ message: 'Ủng hộ đồng bào' }, key).expect(201);
    await donate({ message: 'Khác' }, key).expect(422);
    await donate({ showName: false }).expect(201);
    await donate({ message: 'Ẩn tên', showName: false }).expect(201);
    await donate({ message: '   ', showName: true }).expect(201);
    // 141 code points, a line break, a wrong type: 400 and nothing written.
    await donate({ message: 'a'.repeat(141) }).expect(400);
    await donate({ message: 'dòng 1\ndòng 2' }).expect(400);
    await donate({ showName: 'no' }).expect(400);
    // 140 emoji are 140 characters (280 UTF-16 units): allowed, like the database counts them.
    await donate({ message: '❤'.repeat(140) }).expect(201);
    // A plain destination ignores `showName` but keeps the message as the transfer description
    // (ADR-18): one note row, with the name shown.
    const toPlain = await post('/v1/transfers', donor.token, {
      fromAccountId: donor.accountId,
      toAccountId: plain.accountId,
      amount: '1000',
      message: 'Nội dung thường',
      showName: false,
    }).expect(201);

    const notes = (await db.runner.query('SELECT transfer_id FROM donation_notes')) as {
      transfer_id: string;
    }[];
    expect(notes).toHaveLength(5);
    expect(notes.map(n => n.transfer_id)).toContain(toPlain.body.transferId);
    const [plainNote] = (await db.runner.query(
      'SELECT message, show_name FROM donation_notes WHERE transfer_id = $1',
      [toPlain.body.transferId],
    )) as { message: string; show_name: boolean }[];
    expect(plainNote).toEqual({ message: 'Nội dung thường', show_name: true });

    const detail = await get(`/v1/funds/${fund.accountId}`, plain.token).expect(200);
    expect(
      detail.body.recent.map((r: { donor: string; message: string | null }) => [
        r.donor,
        r.message,
      ]),
    ).toEqual([
      ['Le ••• Tam', '❤'.repeat(140)],
      ['Le ••• Tam', null],
      ['Người ủng hộ ẩn danh', 'Ẩn tên'],
      ['Người ủng hộ ẩn danh', null],
      ['Le ••• Tam', 'Ủng hộ đồng bào'],
    ]);
    // A hidden name does not leave the database at all.
    expect(JSON.stringify(detail.body.recent.slice(2, 4))).not.toContain('Le ');
  });

  it('the flag shows on lookup, on the owner account and in the operator search', async () => {
    const asker = await customer('Nguoi Hoi'),
      fund = await customer('Quy Hoc Bong Mau');
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
      operator,
      {
        reason: 'Quy hoc bong',
      },
      null,
    ).expect(200);
    const [{ number }] = (await db.runner.query(
      'SELECT account_number AS number FROM accounts WHERE id=$1',
      [fund.accountId],
    )) as { number: string }[];
    const lookup = await get(`/v1/accounts/lookup?accountNumber=${number}`, asker.token).expect(
      200,
    );
    expect(lookup.body).toMatchObject({ accountId: fund.accountId, donationAccount: true });
    const own = await get('/v1/accounts', fund.token).expect(200);
    expect(own.body[0]).toMatchObject({ id: fund.accountId, donationAccount: true });
    const search = await get(`/v1/operator/accounts?q=${fund.accountId}`, operator).expect(200);
    expect(search.body.items[0]).toMatchObject({ id: fund.accountId, donationAccount: true });
  });

  it('TC-FUND-20 a fund pays out only after its drive, and still receives then', async () => {
    const donor = await customer('Nguoi Ung Ho', '1000000'),
      fund = await customer('Quy Dot Mau'),
      relief = await customer('Diem Nhan Mau');
    const enable = (availableAt: string | null) =>
      post(
        `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
        operator,
        { reason: 'Dot ung ho', availableAt },
        null,
      ).expect(200);
    const future = new Date(Date.now() + 3_600_000).toISOString();
    expect((await enable(future)).body).toMatchObject({
      deferredCredit: true,
      availableAt: future,
    });

    await transfer(donor, fund, '300000').expect(201);
    await db.runner.query('SELECT * FROM settle_pending_credits($1::uuid, 100)', [fund.accountId]);
    const early = await transfer(fund, relief, '100000').expect(422);
    expect(early.body.errorCode).toBe('FUND_NOT_AVAILABLE');
    const listed = await get('/v1/funds', donor.token).expect(200);
    expect(listed.body.items[0].availableAt).toBe(future);
    const search = await get(`/v1/operator/accounts?q=${fund.accountId}`, operator).expect(200);
    expect(search.body.items[0].fundsAvailableAt).toBe(future);

    // The operator ends the drive now: the fund may pay out, and a late transfer still arrives.
    await enable(new Date().toISOString());
    await transfer(donor, fund, '50000').expect(201);
    await db.runner.query('SELECT * FROM settle_pending_credits($1::uuid, 100)', [fund.accountId]);
    await transfer(fund, relief, '100000').expect(201);
    // The fund page keeps the figures of the drive; the balance is the real one.
    const closed = await get(`/v1/funds/${fund.accountId}`, donor.token).expect(200);
    expect(closed.body).toMatchObject({
      totalReceived: '300000',
      donations: 1,
      balance: '250000',
    });
    expect(closed.body.recent.map((r: { amount: string }) => r.amount)).toEqual(['300000']);
    expect(
      closed.body.perMinute.reduce((n: number, m: { donations: number }) => n + m.donations, 0),
    ).toBe(1);

    const rejected = await db.runner.query(
      `SELECT reject_reason AS reason FROM transfers
        WHERE status = 'REJECTED' AND (from_account_id = $1 OR to_account_id = $1)
        ORDER BY created_at`,
      [fund.accountId],
    );
    expect(rejected).toEqual([{ reason: 'FUND_NOT_AVAILABLE' }]);

    // An ordinary account again: the end is cleared and both directions work.
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/disable`,
      operator,
      { reason: 'Het dot' },
      null,
    ).expect(200);
    expect(
      await db.runner.query('SELECT funds_available_at AS at FROM accounts WHERE id = $1', [
        fund.accountId,
      ]),
    ).toEqual([{ at: null }]);
    await transfer(donor, fund, '50000').expect(201);
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/disable`,
      operator,
      { reason: 'Het dot', availableAt: future },
      null,
    ).expect(400);
  }, 60000);

  it('TC-FUND-22 the drive has a start: earlier transfers arrive but are not counted', async () => {
    const donor = await customer('Nguoi Ung Ho', '1000000'),
      fund = await customer('Quy Co Ngay Mo');
    const enable = (times: object) =>
      post(
        `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
        operator,
        { reason: 'Dot ung ho', ...times },
        null,
      );
    const hour = 3_600_000;
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const opensAt = at(hour),
      availableAt = at(2 * hour);
    const set = await enable({ opensAt, availableAt }).expect(200);
    expect(set.body).toMatchObject({ opensAt, availableAt });
    const search = await get(`/v1/operator/accounts?q=${fund.accountId}`, operator).expect(200);
    expect(search.body.items[0]).toMatchObject({
      fundsOpenAt: opensAt,
      fundsAvailableAt: availableAt,
    });

    await transfer(donor, fund, '10000').expect(201);
    const listed = await get('/v1/funds', donor.token).expect(200);
    expect(listed.body.items[0]).toMatchObject({ opensAt, totalReceived: '0', donations: 0 });

    // The end must follow the start, also when only one of the two is sent.
    await enable({ opensAt: at(3 * hour) }).expect(400);
    await enable({ availableAt: opensAt }).expect(400);

    // Opened now: only what arrives from here on counts.
    await enable({ opensAt: new Date().toISOString() }).expect(200);
    await transfer(donor, fund, '20000').expect(201);
    const open = await get(`/v1/funds/${fund.accountId}`, donor.token).expect(200);
    expect(open.body).toMatchObject({ totalReceived: '20000', donations: 1, availableAt });
  }, 60000);

  it('TC-FUND-21 the full schema keeps transfers.reject_reason in step with REJECT_REASONS', async () => {
    const rows = (await db.runner.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'transfers'::regclass AND conname = 'transfers_reject_reason_check'`,
    )) as { def: string }[];
    const inDatabase = [...rows[0].def.matchAll(/'([A-Z_]+)'::text/g)].map(m => m[1]).sort();
    expect(inDatabase).toEqual([...REJECT_REASONS].sort());
  });

  it('a locked fund leaves the list; the list is served from a 5-second cache', async () => {
    const fund = await customer('Quy Tam Thoi'),
      viewer = await customer('Nguoi Xem');
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
      operator,
      {
        reason: 'Thu nghiem',
      },
      null,
    ).expect(200);
    expect((await get('/v1/funds', viewer.token).expect(200)).body.items).toHaveLength(1);
    await post(
      `/v1/operator/accounts/${fund.accountId}/lock`,
      operator,
      {
        reason: 'OPERATOR_LOCK',
      },
      null,
    ).expect(200);
    // Within 5 s the cached list still shows it; the detail of a locked fund is a 404 once fresh.
    expect((await get('/v1/funds', viewer.token).expect(200)).body.items).toHaveLength(1);
    await get(`/v1/funds/${fund.accountId}`, viewer.token).expect(404);
    await new Promise(resolve => setTimeout(resolve, 5200));
    expect((await get('/v1/funds', viewer.token).expect(200)).body.items).toHaveLength(0);
  }, 30000);
});
