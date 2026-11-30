import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { RECONCILIATION_CHECK_SQL } from '@modules/ledger/reconciliation.service';
import {
  PENDING_ACCOUNTS_SQL,
  PENDING_AGE_SQL,
} from '@modules/ledger/deferred-credit-settlement.service';
import {
  DONATION_SUMMARY_MESSAGE,
  DONATION_SUMMARY_SQL,
} from '@modules/notification/donation-summary.service';
import {
  createRolePermissionsFixture,
  expectAclDenied,
  type RolePermissionsFixture,
} from '../support/db-role-permissions';

/**
 * ADR-17 on the real LOGIN roles (DBS-122 fixture): the api runs as `dbs_api`, the worker as
 * `dbs_worker`, neither superuser nor owner. The donation path, the settlement and the
 * reconciliation must work with exactly the grants of migration 1795000018000, and nothing more.
 */
describe('ADR-17 deferred credit with the real dbs_api and dbs_worker grants', () => {
  let fixture: RolePermissionsFixture;
  let fund: string;
  let transferId: string;

  beforeAll(async () => {
    fixture = await createRolePermissionsFixture();
    fund = fixture.accounts[1];
    const operator = await fixture.app.issuer.token('operator', { sub: randomUUID() });
    await request(fixture.app.url)
      .post(`/v1/operator/accounts/${fund}/deferred-credit/enable`)
      .auth(operator, { type: 'bearer' })
      .send({ reason: 'Quy tu thien' })
      .expect(200);
    // accounts[0] belongs to the first fixture customer; its token is not kept, so mint one for
    // the same owner through the sub stored by onboarding.
    const [{ sub }] = await fixture.owner.query<{ sub: string }[]>(
      `SELECT u.cognito_sub AS sub FROM accounts a JOIN customers c ON c.id=a.customer_id
       JOIN users u ON u.id=c.user_id WHERE a.id=$1`,
      [fixture.accounts[0]],
    );
    const donor = await fixture.app.issuer.token('customer', { sub });
    const res = await request(fixture.app.url)
      .post('/v1/transfers')
      .auth(donor, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        fromAccountId: fixture.accounts[0],
        toAccountId: fund,
        amount: '7000',
        message: 'Ung ho quy',
        showName: false,
      })
      .expect(201);
    transferId = res.body.transferId as string;
  }, 600000);
  afterAll(async () => {
    await fixture?.close();
  });

  it('dbs_api wrote the donation: DEBIT line and pending row, no CREDIT line', async () => {
    const lines = await fixture.owner.query<{ direction: string }[]>(
      'SELECT direction FROM ledger_entries WHERE transfer_id=$1',
      [transferId],
    );
    expect(lines).toEqual([{ direction: 'DEBIT' }]);
    const pending = await fixture.owner.query<{ account_id: string; settled_at: Date | null }[]>(
      'SELECT account_id, settled_at FROM pending_credits WHERE transfer_id=$1',
      [transferId],
    );
    expect(pending).toEqual([{ account_id: fund, settled_at: null }]);
    const notes = await fixture.owner.query<{ message: string; show_name: boolean }[]>(
      'SELECT message, show_name FROM donation_notes WHERE transfer_id=$1',
      [transferId],
    );
    expect(notes).toEqual([{ message: 'Ung ho quy', show_name: false }]);
  });

  it.each([
    ['change a message', "UPDATE donation_notes SET message='x' WHERE transfer_id=$1"],
    ['delete a message', 'DELETE FROM donation_notes WHERE transfer_id=$1'],
  ])('dbs_api may not %s', async (_name, sql) => {
    expect(await expectAclDenied(fixture.api, sql, [transferId])).toBe('42501');
  });

  it('dbs_worker may not read donation messages', async () => {
    expect(
      await expectAclDenied(
        fixture.worker,
        'SELECT message FROM donation_notes WHERE transfer_id=$1',
        [transferId],
      ),
    ).toBe('42501');
  });

  it.each([
    ['settle', 'SELECT * FROM settle_pending_credits($1::uuid, 10)'],
    ['read pending', 'SELECT * FROM pending_credits WHERE account_id=$1'],
    ['settle by hand', 'UPDATE pending_credits SET settled_at=now() WHERE account_id=$1'],
    ['delete pending', 'DELETE FROM pending_credits WHERE account_id=$1'],
  ])('dbs_api may not %s', async (_name, sql) => {
    expect(await expectAclDenied(fixture.api, sql, [fund])).toBe('42501');
  });

  it.each([
    [
      'write a ledger line',
      `INSERT INTO ledger_entries(transfer_id,account_id,direction,amount,balance_after)
       VALUES($1,$2,'CREDIT',7000,7000)`,
      () => [transferId, fund],
    ],
    ['change a balance', 'UPDATE accounts SET balance=balance+1 WHERE id=$1', () => [fund]],
    [
      'add a pending row',
      'INSERT INTO pending_credits(transfer_id,account_id,amount) VALUES($1,$2,1)',
      () => [randomUUID(), fund],
    ],
    ['flip the flag', 'UPDATE accounts SET deferred_credit=false WHERE id=$1', () => [fund]],
  ])('dbs_worker may not %s directly', async (_name, sql, params) => {
    expect(await expectAclDenied(fixture.worker, sql, params())).toBe('42501');
  });

  it('dbs_worker lists, measures, settles and reconciles with its own grants', async () => {
    expect(await fixture.worker.query(PENDING_ACCOUNTS_SQL)).toEqual([{ accountId: fund }]);
    const [{ age }] = await fixture.worker.query<{ age: number }[]>(PENDING_AGE_SQL);
    expect(age).toBeGreaterThanOrEqual(0);
    const mid = await fixture.worker.query<Record<string, unknown>[]>(RECONCILIATION_CHECK_SQL);
    expect(mid[0]).toMatchObject({
      debit_equals_credit: true,
      total_balance_is_zero: true,
      completed_pairs_valid: true,
    });
    const [settled] = await fixture.worker.query<{ settled_count: number }[]>(
      'SELECT settled_count FROM settle_pending_credits($1::uuid, 10)',
      [fund],
    );
    expect(settled.settled_count).toBe(1);
    const [credit] = await fixture.owner.query<{ balance_after: string }[]>(
      "SELECT balance_after::text FROM ledger_entries WHERE transfer_id=$1 AND direction='CREDIT'",
      [transferId],
    );
    const [{ balance }] = await fixture.owner.query<{ balance: string }[]>(
      'SELECT balance::text FROM accounts WHERE id=$1',
      [fund],
    );
    expect(credit.balance_after).toBe(balance);
    const after = await fixture.worker.query<Record<string, unknown>[]>(RECONCILIATION_CHECK_SQL);
    expect(after[0]).toMatchObject({
      debit_equals_credit: true,
      total_balance_is_zero: true,
      completed_pairs_valid: true,
    });
    expect(await fixture.worker.query(PENDING_ACCOUNTS_SQL)).toEqual([]);
  });

  it('BL-452: dbs_worker writes the donation summary, reading only id and user_id of customers', async () => {
    const written = await fixture.worker.query<{ accountId: string }[]>(DONATION_SUMMARY_SQL, [
      0,
      0,
      DONATION_SUMMARY_MESSAGE,
    ]);
    expect(written).toEqual([{ accountId: fund, correlationId: expect.any(String) }]);
    const [row] = await fixture.owner.query<{ donation_count: number; donation_amount: string }[]>(
      `SELECT donation_count, donation_amount::text FROM notification_log
       WHERE kind = 'donations_received' AND account_id = $1`,
      [fund],
    );
    expect(row).toEqual({ donation_count: 1, donation_amount: '7000' });
    expect(
      await expectAclDenied(fixture.worker, 'SELECT full_name FROM customers LIMIT 1', []),
    ).toBe('42501');
  });
});
