import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { putUnderReview } from '../support/account-lock';
import { TransactionService } from '@database/transaction.service';
import { RECONCILIATION_CHECK_SQL } from '@modules/ledger/reconciliation.service';
import { DeferredCreditSettlementService } from '@modules/ledger/deferred-credit-settlement.service';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { sampleSignUp } from '../../src/common/id-card/id-card-sample';
import { fundAccount } from '../support/fund';

/**
 * ADR-17: deferred credit of a donation account, on real PostgreSQL 17 through the real HTTP API.
 * A transfer into the account writes its DEBIT line and a `pending_credits` row; the worker's
 * `settle_pending_credits` writes the CREDIT lines in batches. In between, the invariants count the
 * unsettled rows as money in flight; after a drain everything is exact to the dong.
 */
type Customer = { token: string; userId: string; accountId: string };

describe('ADR-17 deferred credit (donation account)', () => {
  let db: TempDatabase;
  let app: DepositApp;
  let operator: string;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;
  const post = (path: string, token: string, body: object, key: string | null = randomUUID()) => {
    const req = request(app.url).post(path).auth(token, { type: 'bearer' });
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };

  async function customer(name: string, deposit = '0'): Promise<Customer> {
    const sub = randomUUID(),
      token = await app.issuer.token('customer', { sub });
    await post('/v1/customers/me', token, sampleSignUp(name), null).expect(200);
    const [user] = await q<{ id: string }>('SELECT id FROM users WHERE cognito_sub=$1', [sub]);
    const opened = await post('/v1/accounts', token, { type: 'CHECKING' }, null).expect(201);
    if (deposit !== '0') await fundAccount(app, opened.body.id, deposit);
    return { token, userId: user.id, accountId: opened.body.id };
  }

  const enable = (accountId: string, reason = 'Quy tu thien keu goi sau livestream') =>
    post(`/v1/operator/accounts/${accountId}/deferred-credit/enable`, operator, { reason }, null);
  const disable = (accountId: string, reason = 'Chien dich ket thuc') =>
    post(`/v1/operator/accounts/${accountId}/deferred-credit/disable`, operator, { reason }, null);
  const donate = (from: Customer, to: Customer, amount = '1000', key = randomUUID()) =>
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
  const settle = async (accountId: string, limit = 5000) =>
    (
      await q<{ settled_count: number; settled_amount: string }>(
        'SELECT settled_count, settled_amount::text FROM settle_pending_credits($1::uuid, $2)',
        [accountId, limit],
      )
    )[0];
  const balanceOf = async (accountId: string) =>
    (await q<{ balance: string }>('SELECT balance::text FROM accounts WHERE id=$1', [accountId]))[0]
      .balance;
  const pendingOf = async (accountId: string) =>
    (
      await q<{ n: number; total: string }>(
        `SELECT count(*)::int AS n, COALESCE(sum(amount),0)::text AS total
         FROM pending_credits WHERE account_id=$1 AND settled_at IS NULL`,
        [accountId],
      )
    )[0];
  async function reconciliation() {
    const [row] = await q<Record<string, unknown>>(RECONCILIATION_CHECK_SQL);
    return {
      debitEqualsCredit: row.debit_equals_credit,
      totalBalanceIsZero: row.total_balance_is_zero,
      completedPairsValid: row.completed_pairs_valid,
      mismatched: row.mismatched_details,
    };
  }
  const reconciliationOk = {
    debitEqualsCredit: true,
    totalBalanceIsZero: true,
    completedPairsValid: true,
    mismatched: [],
  };

  beforeEach(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { poolMax: 40 });
    operator = await app.issuer.token('operator', { sub: randomUUID() });
  }, 120000);
  afterEach(async () => {
    await app?.close();
    await db?.drop();
  });

  it('operator turns it on for CHECKING only, audited with a fingerprint; idempotent', async () => {
    const fund = await customer('Quy Tu Thien Mau');
    const on = await enable(fund.accountId).expect(200);
    expect(on.body).toMatchObject({ id: fund.accountId, status: 'ACTIVE', deferredCredit: true });
    await enable(fund.accountId).expect(200);
    const audits = await q<{ action: string; metadata: { reason: string; id: string } }>(
      `SELECT action, metadata FROM audit_log WHERE target_id=$1 AND action LIKE 'account.deferred_credit%'
       ORDER BY id`,
      [fund.accountId],
    );
    expect(audits).toHaveLength(2);
    expect(audits[0].metadata.reason).toBe('OPERATOR_DEFERRED_CREDIT');
    expect(audits[0].metadata.id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(audits)).not.toContain('livestream');

    const savings = await post('/v1/accounts', fund.token, { type: 'SAVINGS' }, null).expect(201);
    await enable(savings.body.id).expect(400);
    await enable('00000000-0000-4000-8000-000000000001').expect(404);
    await enable(randomUUID()).expect(404);
    await post(
      `/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`,
      fund.token,
      {
        reason: 'x',
      },
      null,
    ).expect(403);
    await expect(
      q("UPDATE accounts SET deferred_credit=true WHERE type='SYSTEM'"),
    ).rejects.toMatchObject({ driverError: { constraint: 'accounts_deferred_credit_not_system' } });
  });

  it('a donation debits now and credits on settlement; the gap is money in flight', async () => {
    const donor = await customer('Nguoi Ung Ho', '1000000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);

    const res = await donate(donor, fund, '250000').expect(201);
    expect(res.body).toEqual({ transferId: expect.any(String), status: 'COMPLETED' });
    const id = res.body.transferId as string;
    expect(await balanceOf(donor.accountId)).toBe('750000');
    expect(await balanceOf(fund.accountId)).toBe('0');
    const lines = await q<{ direction: string; account_id: string; balance_after: string }>(
      'SELECT direction, account_id, balance_after::text FROM ledger_entries WHERE transfer_id=$1',
      [id],
    );
    expect(lines).toEqual([
      { direction: 'DEBIT', account_id: donor.accountId, balance_after: '750000' },
    ]);
    expect(await pendingOf(fund.accountId)).toEqual({ n: 1, total: '250000' });
    const [transfer] = await q<{ status: string; to_account_id: string }>(
      'SELECT status, to_account_id FROM transfers WHERE id=$1',
      [id],
    );
    expect(transfer).toEqual({ status: 'COMPLETED', to_account_id: fund.accountId });
    // The event still says who received: fraud scoring and notices see it at once.
    const [event] = await q<{ payload: { toAccountId: string; amount: string } }>(
      "SELECT payload FROM outbox_events WHERE aggregate_id=$1 AND event_type='TransferCompleted'",
      [id],
    );
    // `deferredCredit` tells the relay that only `notification` has work to do.
    expect(event.payload).toMatchObject({
      toAccountId: fund.accountId,
      amount: '250000',
      deferredCredit: true,
    });

    const inFlight = await checkLedgerInvariants(db.runner);
    expect(inFlight.status).toBe('PASS');
    expect(inFlight.totals.inFlight).toBe('250000');
    expect(BigInt(inFlight.totals.debit) - BigInt(inFlight.totals.credit)).toBe(250000n);
    expect(inFlight.totals.balance).toBe('-250000');
    expect(await reconciliation()).toEqual(reconciliationOk);

    expect(await settle(fund.accountId)).toEqual({ settled_count: 1, settled_amount: '250000' });
    expect(await balanceOf(fund.accountId)).toBe('250000');
    const [credit] = await q<{ balance_after: string }>(
      "SELECT balance_after::text FROM ledger_entries WHERE transfer_id=$1 AND direction='CREDIT'",
      [id],
    );
    expect(credit.balance_after).toBe('250000');
    expect(await pendingOf(fund.accountId)).toEqual({ n: 0, total: '0' });
    const settled = await checkLedgerInvariants(db.runner);
    expect(settled).toMatchObject({ status: 'PASS', totals: { inFlight: '0', balance: '0' } });
    expect(await reconciliation()).toEqual(reconciliationOk);
    expect(await settle(fund.accountId)).toEqual({ settled_count: 0, settled_amount: '0' });
  });

  it('300 concurrent donations, payments of the fund and settlements in between: exact to the dong', async () => {
    const donors = await Promise.all(
      Array.from({ length: 20 }, (_, i) => customer(`Nguoi Ung Ho ${i}`, '10000000')),
    );
    const fund = await customer('Quy Tu Thien Mau'),
      relief = await customer('Diem Cuu Tro Mau');
    await enable(fund.accountId).expect(200);

    const amounts = Array.from({ length: 300 }, (_, i) => 1000 + (i % 7) * 500);
    let stop = false;
    const settler = (async () => {
      let settledCount = 0;
      while (!stop) {
        settledCount += (await settle(fund.accountId, 37)).settled_count;
        const report = await checkLedgerInvariants(db.runner);
        expect(report.violations).toEqual([]);
      }
      return settledCount;
    })();
    const spends: Promise<request.Response>[] = [];
    // Waves of 50 at once: hundreds of simultaneous sockets to the test server are refused on Windows.
    const responses: request.Response[] = [];
    try {
      for (let start = 0; start < amounts.length; start += 50) {
        const wave = amounts.slice(start, start + 50).map((amount, j) => {
          const i = start + j;
          if (i % 60 === 59)
            spends.push(
              post('/v1/transfers', fund.token, {
                fromAccountId: fund.accountId,
                toAccountId: relief.accountId,
                amount: '500',
              }),
            );
          return donate(donors[i % donors.length], fund, String(amount));
        });
        responses.push(...(await Promise.all(wave)));
      }
    } finally {
      stop = true;
      await settler;
    }
    for (const res of responses) expect(res.status).toBe(201);
    const spent = (await Promise.all(spends)).filter(r => r.status === 201).length;
    for (const r of await Promise.all(spends)) expect([201, 422]).toContain(r.status);

    while ((await settle(fund.accountId, 37)).settled_count > 0);
    const received = amounts.reduce((a, b) => a + b, 0);
    expect(await balanceOf(fund.accountId)).toBe(String(received - spent * 500));
    expect(await balanceOf(relief.accountId)).toBe(String(spent * 500));
    expect(await pendingOf(fund.accountId)).toEqual({ n: 0, total: '0' });
    const report = await checkLedgerInvariants(db.runner);
    expect(report).toMatchObject({ status: 'PASS', totals: { balance: '0', inFlight: '0' } });
    expect(await reconciliation()).toEqual(reconciliationOk);

    // The fund's history in (created_at, id) order has a balance_after that follows every line.
    const history = await q<{ direction: string; amount: string; balance_after: string }>(
      `SELECT direction, amount::text, balance_after::text FROM ledger_entries
       WHERE account_id=$1 ORDER BY created_at, id`,
      [fund.accountId],
    );
    let running = 0n;
    for (const line of history) {
      running += line.direction === 'CREDIT' ? BigInt(line.amount) : -BigInt(line.amount);
      expect(line.balance_after).toBe(running.toString());
    }
    expect(running.toString()).toBe(await balanceOf(fund.accountId));
  }, 300000);

  it('a replay while pending answers the same 201 and adds nothing', async () => {
    const donor = await customer('Nguoi Ung Ho', '100000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    const key = randomUUID();
    const first = await donate(donor, fund, '1000', key).expect(201);
    const again = await donate(donor, fund, '1000', key).expect(201);
    expect(again.body).toEqual(first.body);
    expect(await pendingOf(fund.accountId)).toEqual({ n: 1, total: '1000' });
    expect(await balanceOf(donor.accountId)).toBe('99000');
  });

  it('turning it off: pending still settles, new transfers credit at once again', async () => {
    const donor = await customer('Nguoi Ung Ho', '100000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    await donate(donor, fund, '3000').expect(201);
    await disable(fund.accountId).expect(200);
    const normal = await donate(donor, fund, '2000').expect(201);
    const lines = await q('SELECT 1 FROM ledger_entries WHERE transfer_id=$1', [
      normal.body.transferId,
    ]);
    expect(lines).toHaveLength(2);
    expect(await balanceOf(fund.accountId)).toBe('2000');
    expect(await pendingOf(fund.accountId)).toEqual({ n: 1, total: '3000' });
    const service = new DeferredCreditSettlementService(
      app.app.get(TransactionService),
      { registerGauge: () => undefined } as never,
      { deferredCredit: { intervalMs: 1000, batchSize: 5000 } } as never,
    );
    expect(await service.settleOnce()).toEqual({ accounts: 1, settled: 1, failed: 0, full: false });
    expect(await balanceOf(fund.accountId)).toBe('5000');
    expect(await service.oldestPendingAge()).toBe(0);
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });

  it('locking the fund refuses new donations at once; accepted ones still settle', async () => {
    const donor = await customer('Nguoi Ung Ho', '100000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    await donate(donor, fund, '4000').expect(201);
    await putUnderReview(db.runner, fund.accountId);
    const refused = await donate(donor, fund, '1000').expect(422);
    expect(refused.body.errorCode).toBe('ACCOUNT_NOT_ACTIVE');
    expect(await balanceOf(donor.accountId)).toBe('96000');
    expect(await settle(fund.accountId)).toEqual({ settled_count: 1, settled_amount: '4000' });
    expect(await balanceOf(fund.accountId)).toBe('4000');
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });

  it('a settlement holding the fund row never makes donors wait', async () => {
    const donors = await Promise.all([1, 2, 3].map(i => customer(`Nguoi Ung Ho ${i}`, '100000')));
    const fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    await donate(donors[0], fund, '1000').expect(201);
    // Hold the row exactly as settle_pending_credits does, and keep the settlement open.
    const holder = app.source.createQueryRunner();
    await holder.connect();
    await holder.startTransaction();
    await holder.query('SELECT * FROM settle_pending_credits($1::uuid, 10)', [fund.accountId]);
    const started = Date.now();
    const results = await Promise.all(donors.map(d => donate(d, fund, '1000')));
    expect(Date.now() - started).toBeLessThan(3000);
    for (const res of results) expect(res.status).toBe(201);
    await holder.commitTransaction();
    await holder.release();
    while ((await settle(fund.accountId)).settled_count > 0);
    expect(await balanceOf(fund.accountId)).toBe('4000');
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });

  it('the service settles in batches and asks to run again while a batch was full', async () => {
    const donor = await customer('Nguoi Ung Ho', '100000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    for (let i = 0; i < 5; i += 1) await donate(donor, fund, '1000').expect(201);
    const service = new DeferredCreditSettlementService(
      app.app.get(TransactionService),
      { registerGauge: () => undefined } as never,
      { deferredCredit: { intervalMs: 1000, batchSize: 2 } } as never,
    );
    expect(await service.oldestPendingAge()).toBeGreaterThanOrEqual(0);
    expect(await service.settleOnce()).toEqual({ accounts: 1, settled: 2, failed: 0, full: true });
    expect(await service.settleOnce()).toEqual({ accounts: 1, settled: 2, failed: 0, full: true });
    expect(await service.settleOnce()).toEqual({ accounts: 1, settled: 1, failed: 0, full: false });
    expect(await service.settleOnce()).toEqual({ accounts: 0, settled: 0, failed: 0, full: false });
    expect(await balanceOf(fund.accountId)).toBe('5000');
  });

  it('two settlements at once never credit twice', async () => {
    const donor = await customer('Nguoi Ung Ho', '1000000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    for (let i = 0; i < 20; i += 1) await donate(donor, fund, '1000').expect(201);
    const service = new DeferredCreditSettlementService(
      app.app.get(TransactionService),
      { registerGauge: () => undefined } as never,
      { deferredCredit: { intervalMs: 1000, batchSize: 5000 } } as never,
    );
    const counts = await Promise.all(
      Array.from({ length: 6 }, () => service.settleAccount(fund.accountId, 3)),
    );
    while ((await service.settleAccount(fund.accountId, 3)) > 0);
    expect(counts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20);
    expect(await balanceOf(fund.accountId)).toBe('20000');
    const credits = await q<{ n: number }>(
      "SELECT count(*)::int AS n FROM ledger_entries WHERE account_id=$1 AND direction='CREDIT'",
      [fund.accountId],
    );
    expect(credits[0].n).toBe(20);
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });

  it('pending rows match their transfer and only ever go from unsettled to settled', async () => {
    const donor = await customer('Nguoi Ung Ho', '100000'),
      fund = await customer('Quy Tu Thien Mau'),
      other = await customer('Nguoi Khac');
    await enable(fund.accountId).expect(200);
    const res = await donate(donor, fund, '1000').expect(201);
    const id = res.body.transferId as string;
    // A transfer of 2000 to `other` (not a donation account) has no pending row: a row that names
    // another destination, another amount, or a transfer that does not exist is refused by the key.
    const normal = await donate(donor, other, '2000').expect(201);
    const id2 = normal.body.transferId as string;
    for (const [account, amount, transfer] of [
      [fund.accountId, '2000', id2],
      [other.accountId, '1999', id2],
      [fund.accountId, '1000', randomUUID()],
    ])
      await expect(
        q('INSERT INTO pending_credits(transfer_id,account_id,amount) VALUES($1,$2,$3)', [
          transfer,
          account,
          amount,
        ]),
      ).rejects.toMatchObject({
        driverError: { code: '23503', constraint: 'pending_credits_transfer_fkey' },
      });
    await expect(q('DELETE FROM pending_credits WHERE transfer_id=$1', [id])).rejects.toThrow(
      /cannot be deleted/,
    );
    await expect(
      q('UPDATE pending_credits SET amount=2 WHERE transfer_id=$1', [id]),
    ).rejects.toThrow(/only allows settled_at/);
    await settle(fund.accountId);
    await expect(
      q('UPDATE pending_credits SET settled_at=now() WHERE transfer_id=$1', [id]),
    ).rejects.toThrow(/only allows settled_at/);
    await expect(
      q('SELECT * FROM settle_pending_credits($1::uuid, 0)', [fund.accountId]),
    ).rejects.toThrow(/limit must be 1..20000/);
  });

  it('migration down refuses while credits are unsettled and works once settled', async () => {
    const donor = await customer('Nguoi Ung Ho', '100000'),
      fund = await customer('Quy Tu Thien Mau');
    await enable(fund.accountId).expect(200);
    await donate(donor, fund, '1000').expect(201);
    await app.close();
    // Later migrations go first, so that the next undo is this one.
    for (;;) {
      const [last] = await q<{ name: string }>(
        'SELECT name FROM migrations ORDER BY id DESC LIMIT 1',
      );
      if (last.name === 'AddDeferredCredit1795000018000') break;
      await migrate(db.url, 'undoLast');
    }
    await expect(migrate(db.url, 'undoLast')).rejects.toThrow(/not settled yet/);
    await settle(fund.accountId);
    await migrate(db.url, 'undoLast');
    expect(await q("SELECT to_regclass('public.pending_credits') AS t")).toEqual([{ t: null }]);
    await expect(checkLedgerInvariants(db.runner)).rejects.toThrow(/pending_credits/);
    await migrate(db.url);
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
    app = await startDepositApp(db.url);
  });
});
