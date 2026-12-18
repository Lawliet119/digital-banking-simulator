import type { QueryRunner } from 'typeorm';
import type { Clock } from '@common/clock';
import { parsePositiveMoney } from '@common/money';
import { TransactionService } from '@database/transaction.service';
import { ReconciliationService } from '@modules/ledger';
import {
  INVARIANT_FUNDING_ID,
  postInvariantTransfer,
  seedInvariantLedger,
  type InvariantAccounts,
} from '../support/invariant-fixtures';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

const HOUR = 3_600_000;

/**
 * The worker job adds only what is new to a checkpoint it keeps, and reads the whole ledger again every
 * `reconciliationFullIntervalMs`. `foldMarginSeconds: 0` folds the rows of a run into the checkpoint at once, so the
 * next run really is incremental (the job itself leaves the last minute out).
 */
describe('incremental ledger reconciliation (real PostgreSQL)', () => {
  let db: TempDatabase;
  let service: ReconciliationService;
  let refs: InvariantAccounts;
  let now: number;
  const clock: Clock = { now: () => new Date(now) };
  const q = (sql: string, params: unknown[] = []) => db.runner.query(sql, params);
  const run = () => service.reconcileOnce({ foldMarginSeconds: 0 });

  async function committed<T>(
    fn: (runner: QueryRunner) => Promise<T>,
    runner: QueryRunner = db.runner,
  ): Promise<T> {
    await runner.startTransaction();
    try {
      const result = await fn(runner);
      await runner.commitTransaction();
      return result;
    } catch (error) {
      await runner.rollbackTransaction();
      throw error;
    }
  }
  const transfer = (
    from: string,
    to: string,
    amount: string,
    extra: Partial<Parameters<typeof postInvariantTransfer>[1]> = {},
  ) =>
    committed(r => postInvariantTransfer(r, { actorId: refs.actorId, from, to, amount, ...extra }));

  beforeEach(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    now = Date.now();
    const tx = new TransactionService(db.runner.connection, {
      url: db.url,
      poolMax: 10,
      ssl: false,
      sslCaPath: undefined,
      lockTimeoutMs: 2000,
      statementTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10000,
    });
    service = new ReconciliationService(tx, clock, {
      transfer: {
        perTx: parsePositiveMoney('50000000'),
        perDay: parsePositiveMoney('200000000'),
        otpAbove: parsePositiveMoney('10000000'),
        otpDailyAbove: parsePositiveMoney('10000000'),
        accountConcurrency: 4,
      },
      idempotencyKeyRetentionDays: 7,
      outbox: { retentionDays: 7, processedEventsRetentionDays: 7 },
      rateLimit: { transfersPerMinute: 10, requestsPerIpPerMinute: 100, lookupsPerMinute: 20 },
      reconciliationIntervalMs: 60_000,
      reconciliationFullIntervalMs: HOUR,
      deferredCredit: { intervalMs: 1000, batchSize: 5000 },
      deposit: {
        perTx: parsePositiveMoney('2000000000'),
        approvalThreshold: parsePositiveMoney('100000000'),
      },
      fourEyesRiskConfig: true,
    });
    refs = await committed(seedInvariantLedger);
    expect(await run()).toMatchObject({ status: 'OK', mode: 'full' });
  }, 120_000);

  afterEach(async () => {
    if (db?.runner.isTransactionActive) await db.runner.rollbackTransaction();
    await db?.drop();
  });

  it('the next run reads only what is new and reports the same totals', async () => {
    await transfer(refs.senderId, refs.recipientId, '1000');
    await transfer(INVARIANT_FUNDING_ID, refs.unusedId, '5000', { type: 'DEPOSIT' });
    expect(await run()).toMatchObject({
      mode: 'incremental',
      status: 'OK',
      totalDebit: '1256000',
      totalCredit: '1256000',
      totalBalance: '0',
      mismatchedAccounts: 0,
    });
    // And again with nothing new, from the checkpoint alone.
    expect(await run()).toMatchObject({
      mode: 'incremental',
      status: 'OK',
      totalDebit: '1256000',
    });
  });

  it('catches a balance changed after the checkpoint, on an account with no new activity', async () => {
    await q('UPDATE accounts SET balance = balance + 7 WHERE id = $1', [refs.recipientId]);
    const outcome = await run();
    expect(outcome).toMatchObject({ status: 'MISMATCH', mismatchedAccounts: 1 });
    expect(outcome).toMatchObject({
      details: [{ accountId: refs.recipientId, balance: '250007', ledgerBalance: '250000' }],
    });
  });

  it('catches a new transfer with a missing credit line', async () => {
    await transfer(refs.senderId, refs.recipientId, '1000', {
      entries: [{ direction: 'DEBIT', accountId: refs.senderId, amount: '1000' }],
    });
    expect(await run()).toMatchObject({ status: 'MISMATCH' });
  });

  it('catches a daily counter that no longer matches the debit lines', async () => {
    await q('UPDATE accounts SET sent_today = sent_today + 1 WHERE id = $1', [refs.senderId]);
    expect(await run()).toMatchObject({ status: 'MISMATCH', mismatchedAccounts: 0 });
  });

  it('follows money in flight from the run that sees it unsettled to the run after the settlement', async () => {
    await q('UPDATE accounts SET deferred_credit = true WHERE id = $1', [refs.recipientId]);
    await committed(async r => {
      const id = await postInvariantTransfer(r, {
        actorId: refs.actorId,
        from: refs.senderId,
        to: refs.recipientId,
        amount: '2000',
        entries: [{ direction: 'DEBIT', accountId: refs.senderId, amount: '2000' }],
      });
      await r.query('INSERT INTO pending_credits(transfer_id,account_id,amount) VALUES($1,$2,$3)', [
        id,
        refs.recipientId,
        '2000',
      ]);
    });
    expect(await run()).toMatchObject({ mode: 'incremental', status: 'OK' });
    await q('SELECT * FROM settle_pending_credits($1::uuid, 100)', [refs.recipientId]);
    expect(await run()).toMatchObject({ mode: 'incremental', status: 'OK' });
    expect(await run()).toMatchObject({ mode: 'incremental', status: 'OK' });
  });

  it('confirms with the whole ledger before reporting: a row committed late below the checkpoint is not a mismatch', async () => {
    const late = db.runner.connection.createQueryRunner();
    try {
      // Takes its ledger ids first and commits last: the checkpoint of the next run passes over them.
      await late.startTransaction();
      await postInvariantTransfer(late, {
        actorId: refs.actorId,
        from: INVARIANT_FUNDING_ID,
        to: refs.unusedId,
        amount: '900',
        type: 'DEPOSIT',
      });
      await transfer(refs.senderId, refs.recipientId, '1000');
      expect(await run()).toMatchObject({ mode: 'incremental', status: 'OK' });
      await late.commitTransaction();
      expect(await run()).toMatchObject({ mode: 'full', status: 'OK', mismatchedAccounts: 0 });
      expect(await run()).toMatchObject({ mode: 'incremental', status: 'OK' });
    } finally {
      if (late.isTransactionActive) await late.rollbackTransaction();
      await late.release();
    }
  });

  it('reads the whole ledger again after the interval, which finds what a run on new rows cannot', async () => {
    // A completed transfer with no ledger line at all: no line is new and no balance moved.
    await transfer(refs.senderId, refs.recipientId, '1000', { entries: [] });
    expect(await run()).toMatchObject({ mode: 'incremental', status: 'OK' });
    now += HOUR;
    expect(await run()).toMatchObject({ mode: 'full', status: 'MISMATCH' });
    // Until a run is clean again, every run reads everything.
    expect(await run()).toMatchObject({ mode: 'full', status: 'MISMATCH' });
  });
});
