import { randomUUID } from 'node:crypto';
import { validateEvent } from '@common/events';
import { parsePositiveMoney } from '@common/money';
import { TransactionService } from '@database/transaction.service';
import { DepositService } from '@modules/ledger';
import { accountNumberOf, registerMaker, startCounterDeposit } from '../support/counter-deposit';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';

const FUNDING = '00000000-0000-4000-8000-000000000001';

/**
 * The counter deposit against real PostgreSQL: `DepositService.postForWorkflow`, the posting behind the
 * workflow's `deposit` action (double entry, audit, outbox, atomicity), and the few HTTP facts that only
 * show through `POST /v1/workflows/counter-deposit/start`. These cases came over from the suite of the
 * old `POST /v1/operator/deposits` (DBS-60, DBS-79) when that route was removed; the TC ids are kept.
 */
describe('DBS-60 counter deposit posting (ADR-25)', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let operatorId: string;
  let token: string;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const post = (
    toId: string,
    amount = '1000000',
    instanceId: string = randomUUID(),
    correlationId: string = randomUUID(),
  ) =>
    app.app.get(TransactionService, { strict: false }).run(manager =>
      app.app.get(DepositService, { strict: false }).postForWorkflow(manager, {
        actor: operatorId,
        instanceId,
        nodeId: 'pay',
        toId,
        amount: parsePositiveMoney(amount),
        correlationId,
      }),
    );
  const start = async (accountId: string, amount: string, key: string = randomUUID()) =>
    startCounterDeposit(app.url, token, await accountNumberOf(q, accountId), amount, { key });
  const totals = () =>
    q(
      `SELECT (SELECT count(*) FROM transfers)::int AS transfers,(SELECT count(*) FROM ledger_entries)::int AS lines,(SELECT count(*) FROM audit_log)::int AS audits,(SELECT count(*) FROM outbox_events)::int AS events,(SELECT count(*) FROM idempotency_keys)::int AS keys,(SELECT count(*) FROM workflow_instances)::int AS instances,(SELECT jsonb_object_agg(id,balance::text) FROM accounts) AS balances`,
    );
  const balanceOf = async (id: string) =>
    ((await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [id])) as { b: string }[])[0]
      .b;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { workflow: true });
    const sub = randomUUID();
    token = await app.issuer.token('operator', { sub });
    operatorId = (await registerMaker(q, sub)).id;
  });
  afterEach(async () => {
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('TC-60-12 a missing funding account is an error, not a business rejection, and nothing is kept', async () => {
    const target = await seedDepositTarget(db.runner);
    await q('DELETE FROM accounts WHERE id=$1', [FUNDING]);
    try {
      const before = await totals();
      await expect(post(target.accountId)).rejects.toThrow('Funding account unavailable');
      expect(await totals()).toEqual(before);
    } finally {
      await q("INSERT INTO accounts(id,type) VALUES($1,'SYSTEM')", [FUNDING]);
    }
  });

  it('TC-60-01 deposits 1m with exactly two ledger lines, audit, outbox and stored result', async () => {
    const target = await seedDepositTarget(db.runner),
      instanceId = randomUUID(),
      correlationId = randomUUID();
    const done = await post(target.accountId, '1000000', instanceId, correlationId);
    expect(done).toEqual({ transferId: expect.any(String), errorCode: null });
    const transferId = done.transferId;
    expect(await balanceOf(FUNDING)).toBe('-1000000');
    expect(await balanceOf(target.accountId)).toBe('1000000');
    const [transfer] = await q('SELECT * FROM transfers WHERE id=$1', [transferId]);
    expect(transfer).toMatchObject({
      type: 'DEPOSIT',
      amount: '1000000',
      status: 'COMPLETED',
      from_account_id: FUNDING,
      to_account_id: target.accountId,
      initiated_by: operatorId,
      correlation_id: correlationId,
    });
    expect(
      await q(
        'SELECT account_id,direction,amount::text,balance_after::text FROM ledger_entries WHERE transfer_id=$1 ORDER BY direction',
        [transferId],
      ),
    ).toEqual([
      {
        account_id: target.accountId,
        direction: 'CREDIT',
        amount: '1000000',
        balance_after: '1000000',
      },
      { account_id: FUNDING, direction: 'DEBIT', amount: '1000000', balance_after: '-1000000' },
    ]);
    expect(
      await q(
        'SELECT actor_user_id,actor_role,outcome,correlation_id,metadata FROM audit_log WHERE target_id=$1',
        [transferId],
      ),
    ).toEqual([
      {
        actor_user_id: operatorId,
        actor_role: 'operator',
        outcome: 'SUCCESS',
        correlation_id: correlationId,
        metadata: { id: target.accountId },
      },
    ]);
    const outbox = await q('SELECT payload FROM outbox_events WHERE aggregate_id=$1', [transferId]);
    expect(outbox).toHaveLength(1);
    expect(validateEvent(outbox[0].payload).ok).toBe(true);
    expect(outbox[0].payload).toMatchObject({
      type: 'DEPOSIT',
      fromUserId: null,
      sameOwner: false,
      toUserId: target.userId,
      fromBalanceBefore: '0',
      occurredAt: transfer.created_at.toISOString(),
      correlationId,
    });
    expect(
      await q(
        'SELECT transfer_id,response_code,response_body FROM idempotency_keys WHERE user_id=$1 AND idem_key=$2',
        [operatorId, `wf:${instanceId}:pay`],
      ),
    ).toEqual([
      {
        transfer_id: transferId,
        response_code: 201,
        response_body: { transferId, status: 'COMPLETED' },
      },
    ]);
  });

  it('TC-60-02 SYSTEM may go negative and bypass regular limits; negative source snapshot', async () => {
    const target = await seedDepositTarget(db.runner),
      amount = '300000000';
    const before = await balanceOf(FUNDING);
    const done = await post(target.accountId, amount);
    const [event] = await q('SELECT payload FROM outbox_events WHERE aggregate_id=$1', [
      done.transferId,
    ]);
    expect(event.payload.fromBalanceBefore).toBe(before);
    expect(validateEvent(event.payload).ok).toBe(true);
    expect(await balanceOf(target.accountId)).toBe(amount);
  });

  it('TC-60-03 LOCKED/missing/SYSTEM targets commit a rejection only, correct nullable FK', async () => {
    const locked = await seedDepositTarget(db.runner, 'LOCKED');
    for (const id of [locked.accountId, randomUUID(), FUNDING]) {
      const before = await q('SELECT id,balance::text FROM accounts ORDER BY id');
      const done = await post(id);
      expect(done.errorCode).toBe('ACCOUNT_NOT_ACTIVE');
      const t = done.transferId;
      expect(
        await q('SELECT status,to_account_id,reject_reason FROM transfers WHERE id=$1', [t]),
      ).toEqual([
        {
          status: 'REJECTED',
          to_account_id: id === locked.accountId ? id : null,
          reject_reason: 'ACCOUNT_NOT_ACTIVE',
        },
      ]);
      expect(await q('SELECT id,balance::text FROM accounts ORDER BY id')).toEqual(before);
      expect(
        await q('SELECT count(*)::int AS n FROM ledger_entries WHERE transfer_id=$1', [t]),
      ).toEqual([{ n: 0 }]);
      expect(
        await q('SELECT count(*)::int AS n FROM outbox_events WHERE aggregate_id=$1', [t]),
      ).toEqual([{ n: 0 }]);
      expect(await q('SELECT outcome,metadata FROM audit_log WHERE target_id=$1', [t])).toEqual([
        { outcome: 'REJECTED', metadata: { id, reason: 'ACCOUNT_NOT_ACTIVE' } },
      ]);
      expect(
        await q('SELECT response_code FROM idempotency_keys WHERE transfer_id=$1', [t]),
      ).toEqual([{ response_code: 422 }]);
    }
  });

  it('TC-60-05 the Idempotency-Key of a counter deposit holds 128 characters, not 129', async () => {
    const target = await seedDepositTarget(db.runner);
    const tooLong = await start(target.accountId, '1000', 'k'.repeat(129));
    expect(tooLong.status).toBe(400);
    expect(await balanceOf(target.accountId)).toBe('0');
    const fits = await start(target.accountId, '1000', 'k'.repeat(128));
    expect(fits.status).toBe(202);
    expect(fits.body.status).toBe('COMPLETED');
    expect(await balanceOf(target.accountId)).toBe('1000');
  });

  it('TC-60-06 ten deposits into one account at once lose no money', async () => {
    const target = await seedDepositTarget(db.runner);
    const all = await Promise.all(Array.from({ length: 10 }, () => post(target.accountId, '1000')));
    expect(all.map(done => done.errorCode)).toEqual(Array<null>(10).fill(null));
    expect(await balanceOf(target.accountId)).toBe('10000');
    expect(
      await q('SELECT count(*)::int AS n FROM transfers WHERE to_account_id=$1', [
        target.accountId,
      ]),
    ).toEqual([{ n: 10 }]);
  });

  it('TC-79-06 a retry of a refused counter deposit is the same FAILED instance and writes nothing new', async () => {
    const locked = await seedDepositTarget(db.runner, 'LOCKED'),
      key = randomUUID();
    const first = await start(locked.accountId, '5000', key);
    expect(first.status).toBe(202);
    expect(first.body.status).toBe('FAILED');
    const before = await totals();
    const again = await start(locked.accountId, '5000', key);
    expect(again.status).toBe(202);
    expect(again.body).toEqual(first.body);
    expect(await totals()).toEqual(before);
    expect(
      await q('SELECT status FROM transfers WHERE to_account_id=$1', [locked.accountId]),
    ).toEqual([{ status: 'REJECTED' }]);
  });

  async function fault(table: string, timing: string, body: string, action: () => Promise<void>) {
    const allowed = new Set([
      'audit_log',
      'outbox_events',
      'ledger_entries',
      'accounts',
      'idempotency_keys',
    ]);
    if (!allowed.has(table)) throw Error('Bad fixture table');
    await q(
      `CREATE FUNCTION dbs60_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body}; RETURN NEW; END $$`,
    );
    await q(
      `CREATE TRIGGER dbs60_fail ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION dbs60_fail()`,
    );
    try {
      await action();
    } finally {
      await q(`DROP TRIGGER dbs60_fail ON ${table}`);
      await q('DROP FUNCTION dbs60_fail()');
    }
  }

  it.each([
    ['TC-60-07', 'audit_log', 'BEFORE INSERT', "RAISE EXCEPTION 'audit failed'", 'audit failed'],
    [
      'TC-60-08a',
      'outbox_events',
      'BEFORE INSERT',
      "RAISE EXCEPTION 'outbox failed'",
      'outbox failed',
    ],
    [
      'TC-60-08b',
      'ledger_entries',
      'BEFORE INSERT',
      "IF NEW.direction='CREDIT' THEN RAISE EXCEPTION 'credit failed'; END IF",
      'credit failed',
    ],
    [
      'TC-60-09',
      'accounts',
      'BEFORE UPDATE',
      "IF NEW.type <> 'SYSTEM' THEN RAISE EXCEPTION 'target update failed'; END IF",
      'target update failed',
    ],
  ])(
    '%s actual %s failure rolls back everything and a retry of the same step succeeds',
    async (_id, table, timing, body, message) => {
      const target = await seedDepositTarget(db.runner),
        instanceId = randomUUID(),
        before = await totals();
      await fault(table, timing, body, async () => {
        await expect(post(target.accountId, '1000000', instanceId)).rejects.toThrow(message);
        expect(await totals()).toEqual(before);
      });
      expect((await post(target.accountId, '1000000', instanceId)).errorCode).toBeNull();
    },
  );

  it('TC-60-07b a failing audit of a refused deposit leaves no rejected transfer and no key', async () => {
    const target = await seedDepositTarget(db.runner, 'LOCKED'),
      before = await totals();
    await fault('audit_log', 'BEFORE INSERT', "RAISE EXCEPTION 'audit failed'", async () => {
      await expect(post(target.accountId)).rejects.toThrow('audit failed');
      expect(await totals()).toEqual(before);
    });
  });

  it('TC-60-09b a failing final key UPDATE rolls back successful and rejected results', async () => {
    for (const status of ['ACTIVE', 'LOCKED'] as const) {
      const target = await seedDepositTarget(db.runner, status),
        instanceId = randomUUID(),
        before = await totals();
      await fault(
        'idempotency_keys',
        'BEFORE UPDATE',
        "RAISE EXCEPTION 'result storage failed'",
        async () => {
          await expect(post(target.accountId, '1000', instanceId)).rejects.toThrow(
            'result storage failed',
          );
          expect(await totals()).toEqual(before);
        },
      );
      expect((await post(target.accountId, '1000', instanceId)).errorCode).toBe(
        status === 'ACTIVE' ? null : 'ACCOUNT_NOT_ACTIVE',
      );
    }
  });

  it('TC-60-10 a funding lock timeout is 503, rolls back the instance too, and the same key works after', async () => {
    const target = await seedDepositTarget(db.runner),
      key = randomUUID(),
      before = await totals(),
      held = app.source.createQueryRunner();
    await held.connect();
    await held.startTransaction();
    try {
      await held.query('SELECT id FROM accounts WHERE id=$1 FOR UPDATE', [FUNDING]);
      const res = await start(target.accountId, '1000', key);
      expect(res.status).toBe(503);
      expect(res.body.errorCode).toBe('SERVICE_TEMPORARILY_UNAVAILABLE');
      expect(res.headers['retry-after']).toMatch(/^\d+$/);
      expect(await totals()).toEqual(before);
    } finally {
      await held.rollbackTransaction();
      await held.release();
    }
    const after = await start(target.accountId, '1000', key);
    expect(after.status).toBe(202);
    expect(after.body.status).toBe('COMPLETED');
    expect(await balanceOf(target.accountId)).toBe('1000');
  });

  it('TC-60-11 exact above 2^53 across money tables and event; a funding capacity overflow is atomic', async () => {
    const target = await seedDepositTarget(db.runner),
      amount = '9007199254740993';
    const done = await post(target.accountId, amount);
    expect(await balanceOf(target.accountId)).toBe(amount);
    expect(
      await q('SELECT amount::text FROM ledger_entries WHERE transfer_id=$1', [done.transferId]),
    ).toEqual([{ amount }, { amount }]);
    const [event] = await q('SELECT payload FROM outbox_events WHERE aggregate_id=$1', [
      done.transferId,
    ]);
    expect(event.payload.amount).toBe(amount);
    expect(validateEvent(event.payload).ok).toBe(true);
    const capTarget = await seedDepositTarget(db.runner);
    const capacity = (2n ** 63n + BigInt(await balanceOf(FUNDING))).toString();
    expect((await post(capTarget.accountId, capacity)).errorCode).toBeNull();
    const before = await totals();
    await expect(post(target.accountId, '1')).rejects.toThrow();
    expect(await totals()).toEqual(before);
  });
});
