import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { DomainEvent } from '@common/events';
import { TransactionService } from '@database/transaction.service';
import type { SqsClient } from '@libs/sqs';
import { AuditService } from '@modules/audit';
import { DonationSummaryService, NotificationConsumer } from '@modules/notification';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { fundAccount } from '../support/fund';

type App = Awaited<ReturnType<typeof startDepositApp>>;

/**
 * BL-452 (ADR-17): a donation tells the donor only; the owner of the donation account gets one
 * summary notice for the donations credited since the last one, at most one a minute, never two
 * for the same window even with two workers.
 */
describe('BL-452 donation summary notices', () => {
  let db: TempDatabase;
  let source: DataSource;
  let app: App;
  let consumer: NotificationConsumer;
  let summary: DonationSummaryService;
  let operator: string;
  const q = async <T>(sql: string, args: unknown[] = []) =>
    (await db.runner.query(sql, args)) as T[];

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { notifications: true });
    operator = await app.issuer.token('operator', { sub: randomUUID() });
    source = await new DataSource({ type: 'postgres', url: db.url }).initialize();
    const tx = new TransactionService(source, {
      lockTimeoutMs: 2000,
      statementTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10000,
    } as never);
    const audit = new AuditService(tx);
    consumer = new NotificationConsumer(
      tx,
      {} as SqsClient,
      { notificationQueueUrl: 'http://localhost:9324/000000000000/notification-events' } as never,
      audit,
    );
    summary = new DonationSummaryService(tx, audit, { intervalMs: 15000 });
  }, 120000);
  afterEach(async () => {
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });
  afterAll(async () => {
    try {
      await app?.close();
      await source?.destroy();
    } finally {
      await db?.drop();
    }
  });

  const post = (path: string, token: string, body: object) =>
    request(app.url)
      .post(path)
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send(body);

  async function customer(deposit = '0') {
    const row = await seedDepositTarget(db.runner);
    if (deposit !== '0') await fundAccount(app, row.accountId, deposit);
    return { ...row, token: await app.issuer.token('customer', { sub: row.sub }) };
  }

  async function deliver() {
    const events = await q<{ payload: DomainEvent }>(
      `SELECT payload FROM outbox_events o
       WHERE NOT EXISTS (SELECT 1 FROM notification_log n WHERE n.event_id = o.event_id)
       ORDER BY id`,
    );
    for (const { payload } of events) await consumer.handle(payload);
  }

  const settle = (accountId: string) =>
    q('SELECT * FROM settle_pending_credits($1::uuid, 1000)', [accountId]);
  const summaries = (accountId: string) =>
    q<{ donation_count: number; donation_amount: string; user_id: string; message: string }>(
      `SELECT donation_count, donation_amount::text, user_id, message FROM notification_log
       WHERE kind = 'donations_received' AND account_id = $1 ORDER BY period_end`,
      [accountId],
    );

  let fund: Awaited<ReturnType<typeof customer>>;
  let donorA: Awaited<ReturnType<typeof customer>>;
  let donorB: Awaited<ReturnType<typeof customer>>;
  const donate = (from: typeof donorA, amount: string) =>
    post('/v1/transfers', from.token, {
      fromAccountId: from.accountId,
      toAccountId: fund.accountId,
      amount,
    }).expect(201);

  it('the donor is told, the owner is not; one summary for five donations, none again within the minute', async () => {
    fund = await customer();
    donorA = await customer('1000000');
    donorB = await customer('1000000');
    await post(`/v1/operator/accounts/${fund.accountId}/deferred-credit/enable`, operator, {
      reason: 'Quy tu thien',
    }).expect(200);
    for (const amount of ['1000', '1000', '1000']) await donate(donorA, amount);
    for (const amount of ['2000', '2000']) await donate(donorB, amount);
    await deliver();

    const byUser = await q<{ user_id: string; direction: string; n: number }>(
      `SELECT user_id, direction, count(*)::int AS n FROM notification_log
       WHERE kind = 'transfer_completed' AND transfer_id IS NOT NULL
         AND account_id IN ($1, $2, $3) AND direction IN ('DEBIT', 'CREDIT')
         AND transfer_id IN (SELECT transfer_id FROM pending_credits)
       GROUP BY 1, 2 ORDER BY 3`,
      [fund.accountId, donorA.accountId, donorB.accountId],
    );
    expect(byUser).toEqual([
      { user_id: donorB.userId, direction: 'DEBIT', n: 2 },
      { user_id: donorA.userId, direction: 'DEBIT', n: 3 },
    ]);

    // Credited donations only: nothing yet before the settlement.
    expect(await summary.summarizeOnce({ marginSeconds: 0 })).toBe(0);
    await settle(fund.accountId);
    expect(await summary.summarizeOnce({ marginSeconds: 0 })).toBe(1);
    expect(await summary.summarizeOnce({ marginSeconds: 0 })).toBe(0);
    expect(await summaries(fund.accountId)).toEqual([
      {
        donation_count: 5,
        donation_amount: '7000',
        user_id: fund.userId,
        message: 'Tài khoản nhận ủng hộ của bạn vừa nhận thêm tiền',
      },
    ]);
    const audits = await q<{ target_id: string; metadata: { count: number } }>(
      `SELECT target_id, metadata FROM audit_log
       WHERE action = 'notification.sent' AND target_type = 'account' AND target_id = $1`,
      [fund.accountId],
    );
    expect(audits).toEqual([{ target_id: fund.accountId, metadata: { count: 1 } }]);

    const page = await request(app.url)
      .get('/v1/notifications?filter=in')
      .auth(fund.token, { type: 'bearer' })
      .expect(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.items[0]).toMatchObject({
      kind: 'donations_received',
      transfer: null,
      donations: { count: 5, amount: '7000' },
    });
    expect(Date.parse(page.body.items[0].donations.to)).toBeGreaterThan(
      Date.parse(page.body.items[0].donations.from),
    );
  });

  it('the next summary starts where the last one ended; an unsettled donation waits', async () => {
    await donate(donorA, '3000');
    await donate(donorB, '4000');
    await settle(fund.accountId);
    await donate(donorA, '5000');
    expect(await summary.summarizeOnce({ marginSeconds: 0, minGapSeconds: 0 })).toBe(1);
    expect(
      (await summaries(fund.accountId)).map(s => [s.donation_count, s.donation_amount]),
    ).toEqual([
      [5, '7000'],
      [2, '7000'],
    ]);
    await settle(fund.accountId);
    expect(await summary.summarizeOnce({ marginSeconds: 0, minGapSeconds: 0 })).toBe(1);
    expect((await summaries(fund.accountId)).at(-1)).toMatchObject({
      donation_count: 1,
      donation_amount: '5000',
    });
  });

  it('two workers at once write one summary', async () => {
    await donate(donorA, '6000');
    await settle(fund.accountId);
    const written = await Promise.all([
      summary.summarizeOnce({ marginSeconds: 0, minGapSeconds: 0 }),
      summary.summarizeOnce({ marginSeconds: 0, minGapSeconds: 0 }),
    ]);
    expect(written[0] + written[1]).toBe(1);
    const all = await summaries(fund.accountId);
    expect(all.reduce((sum, s) => sum + BigInt(s.donation_amount), 0n)).toBe(25000n);
  });

  it('donations credited just before the account stops being a donation account are still summarized', async () => {
    await donate(donorA, '7000');
    await settle(fund.accountId);
    await post(`/v1/operator/accounts/${fund.accountId}/deferred-credit/disable`, operator, {
      reason: 'Dong quy',
    }).expect(200);
    expect(await summary.summarizeOnce({ marginSeconds: 0, minGapSeconds: 0 })).toBe(1);
    expect((await summaries(fund.accountId)).at(-1)).toMatchObject({
      donation_count: 1,
      donation_amount: '7000',
    });
  });
});
