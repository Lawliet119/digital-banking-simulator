import { randomUUID } from 'node:crypto';
import { installSilentRootLogger } from '../support/silent-root-logger';
import { register as defaultRegister } from 'prom-client';
import request from 'supertest';
import { DataSource } from 'typeorm';
import type { DomainEvent } from '@common/events';
import { MetricsService } from '@common/metrics';
import type { EmfDocument } from '@common/metrics/emf';
import { LATENCY_BOUNDS_MS } from '@common/metrics/latency-histogram';
import { PoisonMessageError, type SqsMessage } from '@libs/sqs';
import { MlModelRegistry } from '@modules/risk/ml/ml-model-registry';
import { RiskScoringConsumer } from '@modules/risk/risk-scoring.consumer';
import { checkLedgerInvariants } from '../support/invariants';
import { startDepositApp } from '../support/deposit-app';
import { ACCOUNT_LOCKED_SAMPLE } from '../support/event-samples';
import {
  buildRiskConsumer,
  eventFor,
  riskFixtures,
  type RiskConsumerParts,
} from '../support/risk-consumer';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

installSilentRootLogger();

/**
 * DBS-111: the risk-events consumer on real PostgreSQL. Transfers are made through the real HTTP
 * app; the event handed to the consumer is the exact outbox payload the relay would send. Redis is
 * down here, so every rule set and every count comes from SQL (the Redis path: services spec). The score itself
 * (what the model says, the flag at 50, a model fault stopping the decision) is `one-score-worker.db-spec`; here
 * are the guarantees of the consumer: one decision per transfer, atomic writes, the metrics, the worker's rights.
 * Design: docs/features/DBS-111-risk-scoring-consumer.md.
 */
const SNAPSHOT_KEYS = [
  'accountAgeHours',
  'amount',
  'distinctRecipients24h',
  'fromBalanceBefore',
  'historyCount30d',
  'medianAmount30d',
  'minutesSinceReverse',
  'ml',
  'newRecipients1h',
  'rule',
  'sameOwner',
  'txCount10m',
  'txCount1h',
];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const message = (receiveCount: number): SqsMessage => ({
  MessageId: randomUUID(),
  Attributes: { ApproximateReceiveCount: String(receiveCount) },
});

describe('DBS-111 risk scoring consumer on PostgreSQL', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let source: DataSource;
  let parts: RiskConsumerParts;
  let registry: MlModelRegistry;
  let fx: ReturnType<typeof riskFixtures>;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;
  const count = async (sql: string, args: unknown[]) =>
    (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, args))[0].n;

  /** BRD AC-9.1: a new account with 21M sends 20M to another owner: the model scores it 50 or more, a flag opens. */
  async function ac91() {
    const an = await fx.customer('Trần Văn An');
    const binh = await fx.customer('Nguyễn Thị Bình');
    await fx.deposit(an.accounts[0], '21000000');
    const transferId = await fx.transfer(an.token, an.accounts[0], binh.accounts[0], '20000000');
    return { transferId, event: await eventFor(db.runner, transferId) };
  }

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url);
    fx = riskFixtures(app);
    source = await new DataSource({
      type: 'postgres',
      url: db.url,
      extra: { max: 10 },
    }).initialize();
    registry = MlModelRegistry.load();
    parts = buildRiskConsumer(source, { models: registry });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    const report = await checkLedgerInvariants(db.runner);
    expect(report.violations).toEqual([]);
  });
  afterAll(async () => {
    try {
      await app?.close();
      await source?.destroy();
    } finally {
      await db?.drop();
    }
  });

  it('TC-111-01 AC-9.1: a flagged transfer writes decision, flag, audit and the dedup row in one go, with the event correlationId', async () => {
    const { transferId, event } = await ac91();

    await parts.consumer.handle(event, message(1));

    const [decision] = await q<{ rule_score: number; feature_snapshot: Record<string, unknown> }>(
      `SELECT event_id, rule_set_version, rule_score, feature_snapshot
         FROM risk_decisions WHERE transfer_id = $1`,
      [transferId],
    );
    expect(decision).toMatchObject({ event_id: event.eventId, rule_set_version: 7 });
    expect(decision.rule_score).toBeGreaterThanOrEqual(50);
    const snapshot = decision.feature_snapshot;
    expect(Object.keys(snapshot).sort()).toEqual(SNAPSHOT_KEYS);
    expect(JSON.stringify(snapshot)).not.toMatch(UUID);
    expect(snapshot).toMatchObject({ amount: '20000000', sameOwner: false });

    expect(
      await q(
        'SELECT score, risk_level, rule_set_version, review_status, source FROM fraud_flags WHERE transfer_id = $1',
        [transferId],
      ),
    ).toEqual([
      {
        score: decision.rule_score,
        risk_level: decision.rule_score >= 80 ? 'HIGH' : 'MEDIUM',
        rule_set_version: 7,
        review_status: 'OPEN',
        source: 'MODEL',
      },
    ]);
    // The six rules are gone: nothing is written to `fraud_rule_hits`.
    expect(await count('fraud_rule_hits WHERE transfer_id = $1', [transferId])).toBe(0);
    expect(
      await q(
        `SELECT actor_user_id, actor_role, outcome, target_type, correlation_id, metadata
           FROM audit_log WHERE action = 'fraud.flagged' AND target_id = $1`,
        [transferId],
      ),
    ).toEqual([
      {
        actor_user_id: null,
        actor_role: 'worker',
        outcome: 'SUCCESS',
        target_type: 'transfer',
        correlation_id: event.correlationId,
        metadata: { count: 3 },
      },
    ]);
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = $1", [event.eventId]),
    ).toBe(1);
  });

  it('TC-111-04 AC-9.2: the same event twice → one decision, one flag, one audit; the second never reads features', async () => {
    const { transferId, event } = await ac91();
    const extract = jest.spyOn(parts.provider, 'extract');
    await parts.consumer.handle(event, message(1));
    await parts.consumer.handle(event, message(2));
    expect(extract).toHaveBeenCalledTimes(1);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(
      await count("audit_log WHERE action = 'fraud.flagged' AND target_id = $1", [transferId]),
    ).toBe(1);
  });

  it('TC-111-05 two different events of one transfer, prepared together then claimed concurrently → one decision, one flag, no error', async () => {
    const { transferId, event } = await ac91();
    const copy = { ...event, eventId: randomUUID() };
    let arrived = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    class BarrierConsumer extends RiskScoringConsumer {
      protected override async prepare(e: DomainEvent): Promise<unknown> {
        const prepared = await super.prepare(e);
        if (++arrived === 2) release();
        await gate; // both are prepared (neither sees a decision) before either transaction opens
        return prepared;
      }
    }
    const racing = buildRiskConsumer(source, {
      models: registry,
      make: (...args) => new BarrierConsumer(...args),
    });
    await Promise.all([
      racing.consumer.handle(event, message(1)),
      racing.consumer.handle(copy, message(1)),
    ]);
    const [decision] = await q<{ event_id: string }>(
      'SELECT event_id FROM risk_decisions WHERE transfer_id = $1',
      [transferId],
    );
    expect([event.eventId, copy.eventId]).toContain(decision.event_id);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(
      await count("audit_log WHERE action = 'fraud.flagged' AND target_id = $1", [transferId]),
    ).toBe(1);
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = ANY($1::uuid[])", [
        [event.eventId, copy.eventId],
      ]),
    ).toBe(2);
  });

  it('TC-111-06 without the early check, an event that loses the decision claim commits only its dedup row', async () => {
    const { transferId, event } = await ac91();
    await parts.consumer.handle(event, message(1));
    class NoEarlyCheck extends RiskScoringConsumer {
      protected override earlyDedup(): Promise<boolean> {
        return Promise.resolve(false);
      }
    }
    const late = buildRiskConsumer(source, {
      models: registry,
      make: (...args) => new NoEarlyCheck(...args),
    });
    const copy = { ...event, eventId: randomUUID() };
    const extract = jest.spyOn(late.provider, 'extract');
    await late.consumer.handle(copy, message(1));
    expect(extract).toHaveBeenCalledTimes(1); // it really went past prepare to the claim
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(
      await count("audit_log WHERE action = 'fraud.flagged' AND target_id = $1", [transferId]),
    ).toBe(1);
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = $1", [copy.eventId]),
    ).toBe(1);
  });

  it('TC-111-07 a DEPOSIT is claimed and not scored', async () => {
    const thao = await fx.customer('Mai Phương Thảo');
    await fx.deposit(thao.accounts[0], '3000000');
    const [{ payload }] = await q<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events
        WHERE event_type = 'TransferCompleted' AND payload->>'type' = 'DEPOSIT' AND payload->>'toAccountId' = $1`,
      [thao.accounts[0]],
    );
    await parts.consumer.handle(payload, message(1));
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = $1", [payload.eventId]),
    ).toBe(1);
    expect(await count('risk_decisions WHERE transfer_id = $1', [payload.transferId])).toBe(0);
  });

  it('TC-111-20 a transfer into a deferred-credit account is not scored; money out of the fund and ordinary transfers still are', async () => {
    const operator = await app.issuer.token('operator', { sub: randomUUID() });
    const donor = await fx.customer('Lê Văn Góp');
    const fund = await fx.customer('Quỹ Ủng Hộ');
    await fx.deposit(donor.accounts[0], '1000000');
    await fx.deposit(fund.accounts[0], '1000000');
    const setDeferred = (action: 'enable' | 'disable') =>
      request(app.url)
        .post(`/v1/operator/accounts/${fund.accounts[0]}/deferred-credit/${action}`)
        .auth(operator, { type: 'bearer' })
        .send({ reason: 'Quy tu thien' })
        .expect(200);
    await setDeferred('enable');
    const donationId = await fx.transfer(donor.token, donor.accounts[0], fund.accounts[0], '1000');
    const payoutId = await fx.transfer(fund.token, fund.accounts[0], donor.accounts[0], '2000');
    const extract = jest.spyOn(parts.provider, 'extract');

    const donation = await eventFor(db.runner, donationId);
    await parts.consumer.handle(donation, message(1));
    expect(await count('risk_decisions WHERE transfer_id = $1', [donationId])).toBe(0);
    expect(await count('fraud_flags WHERE transfer_id = $1', [donationId])).toBe(0);
    // Handled: claimed like a deposit, so the message is not redelivered, and no feature was read.
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = $1", [donation.eventId]),
    ).toBe(1);
    expect(extract).not.toHaveBeenCalled();

    await parts.consumer.handle(await eventFor(db.runner, payoutId), message(1));
    expect(await count('risk_decisions WHERE transfer_id = $1', [payoutId])).toBe(1);

    // What makes it a donation is the row written with the transfer, not the flag of the account today.
    await q('SELECT * FROM settle_pending_credits($1::uuid, 1000)', [fund.accounts[0]]);
    const late = { ...donation, eventId: randomUUID() };
    await setDeferred('disable');
    await parts.consumer.handle(late, message(1));
    expect(await count('risk_decisions WHERE transfer_id = $1', [donationId])).toBe(0);
  });

  it('TC-111-08 an AccountStatusChanged on risk-events is poison at once and writes nothing', async () => {
    const event = { ...ACCOUNT_LOCKED_SAMPLE, eventId: randomUUID() };
    await expect(parts.consumer.handle(event, message(1))).rejects.toBeInstanceOf(
      PoisonMessageError,
    );
    expect(await count('processed_events WHERE event_id = $1', [event.eventId])).toBe(0);
  });

  it('TC-111-09 a model that fails rolls everything back and is retried, then dead-lettered at the fifth receive (ADR-14)', async () => {
    const { transferId, event } = await ac91();
    const broken = buildRiskConsumer(source, { models: MlModelRegistry.load('does-not-exist') });
    const first = broken.consumer.handle(event, message(1));
    await expect(first).rejects.toThrow(/One-score/);
    await expect(first).rejects.not.toBeInstanceOf(PoisonMessageError);
    await expect(broken.consumer.handle(event, message(5))).rejects.toBeInstanceOf(
      PoisonMessageError,
    );
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = $1", [event.eventId]),
    ).toBe(0);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(0);
  });

  /** A real MetricsService whose lines are collected; `start` fixes the baseline of the shared counters. */
  async function collectingMetrics() {
    const docs: EmfDocument[] = [];
    const metrics = new MetricsService(
      { enabled: true, flushMs: 600_000 },
      { role: 'worker' } as never,
      doc => docs.push(doc),
    );
    await metrics.start();
    return { metrics, docs };
  }
  const metricNames = (doc: EmfDocument) => doc._aws.CloudWatchMetrics[0].Metrics.map(m => m.Name);

  it('TC-204-07 a flagged transfer writes risk_decision_total and risk_transfer_to_flag_ms, equal to fraud_flags.created_at - transfers.created_at, with no personal data', async () => {
    const { metrics, docs } = await collectingMetrics();
    const withMetrics = buildRiskConsumer(source, { metrics, models: registry });
    const { transferId, event } = await ac91();

    await withMetrics.consumer.handle(event, message(1));
    await metrics.flush();

    const [decision] = docs.filter(d => metricNames(d).includes('risk_decision_total'));
    expect(decision).toMatchObject({ Role: 'worker', risk_decision_total: 1 });
    // DBS-187: one `[Role]` line, the denominator of the flag rate.
    expect(decision._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Role']]);

    // Same base as the consumer (fraud_flags.created_at − event occurredAt, the transfer's commit
    // time): transfers.created_at can differ by a few ms and land in the next bucket near a bound.
    const [lag] = await q<{ lag_ms: number }>(
      `SELECT EXTRACT(EPOCH FROM f.created_at - $2::timestamptz) * 1000 AS lag_ms
         FROM fraud_flags f WHERE f.transfer_id = $1`,
      [transferId, String((event as { occurredAt: string }).occurredAt)],
    );
    const [flag] = docs.filter(d => metricNames(d).includes('risk_transfer_to_flag_ms'));
    expect(flag._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Role']]);
    const samples = flag.risk_transfer_to_flag_ms as number[];
    expect(samples).toHaveLength(1);
    // The sample is the upper bound of the bucket the real lag falls in (see LatencyHistogram).
    const bucket = LATENCY_BOUNDS_MS.find(bound => Number(lag.lag_ms) <= bound);
    expect(samples[0]).toBe(bucket);
    expect(samples[0]).toBeLessThanOrEqual(5000); // SLO p95 < 5 s, even with a cold database

    const text = JSON.stringify(docs);
    expect(text).not.toMatch(UUID);
    expect(text).not.toContain(transferId);
    expect(text).not.toContain('20000000');
    // Only the two metrics of this test: other counters (e.g. the rule-set Redis fallback, which
    // carries `Reason`) may flush in the same window.
    for (const doc of docs.filter(d =>
      metricNames(d).some(m => m === 'risk_decision_total' || m === 'risk_transfer_to_flag_ms'),
    )) {
      const dims = Object.keys(doc).filter(k => k !== '_aws' && !metricNames(doc).includes(k));
      expect(dims.every(k => k === 'Role')).toBe(true);
    }
  });

  it('TC-204-07 a duplicate delivery and a LOW transfer add no flag-lag sample, and the duplicate no decision', async () => {
    const { metrics, docs } = await collectingMetrics();
    const withMetrics = buildRiskConsumer(source, { metrics, models: registry });
    const { event } = await ac91();
    await withMetrics.consumer.handle(event, message(1));
    await metrics.flush();
    docs.length = 0;

    await withMetrics.consumer.handle({ ...event, eventId: randomUUID() }, message(1));
    await metrics.flush();
    expect(docs).toEqual([]);

    const sender = await fx.customer('Khách LOW A');
    const recipient = await fx.customer('Khách LOW B');
    await fx.deposit(sender.accounts[0], '5000000');
    const lowId = await fx.transfer(
      sender.token,
      sender.accounts[0],
      recipient.accounts[0],
      '1000',
    );
    await withMetrics.consumer.handle(await eventFor(db.runner, lowId), message(1));
    await metrics.flush();
    expect(docs.filter(d => metricNames(d).includes('risk_transfer_to_flag_ms'))).toEqual([]);
    expect(docs.filter(d => metricNames(d).includes('risk_decision_total'))).toHaveLength(1);
  });

  it('TC-187-06 a flag counts risk_flag_total once with its RiskLevel; a LOW transfer and a duplicate count nothing', async () => {
    const { metrics, docs } = await collectingMetrics();
    const withMetrics = buildRiskConsumer(source, { metrics, models: registry });
    const { transferId, event } = await ac91();
    await withMetrics.consumer.handle(event, message(1));
    await metrics.flush();

    const flags = docs.filter(d => metricNames(d).includes('risk_flag_total'));
    expect(flags).toHaveLength(1);
    const [{ risk_level: level }] = await q<{ risk_level: string }>(
      'SELECT risk_level FROM fraud_flags WHERE transfer_id = $1',
      [transferId],
    );
    expect(flags[0]).toMatchObject({ Role: 'worker', RiskLevel: level, risk_flag_total: 1 });
    expect(flags[0]._aws.CloudWatchMetrics[0].Dimensions).toEqual([
      ['Role', 'RiskLevel'],
      ['Role'],
    ]);
    expect(JSON.stringify(flags)).not.toMatch(UUID);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);

    docs.length = 0;
    await withMetrics.consumer.handle({ ...event, eventId: randomUUID() }, message(1)); // duplicate
    const sender = await fx.customer('Khách LOW C');
    const recipient = await fx.customer('Khách LOW D');
    await fx.deposit(sender.accounts[0], '5000000');
    const lowId = await fx.transfer(
      sender.token,
      sender.accounts[0],
      recipient.accounts[0],
      '1000',
    );
    await withMetrics.consumer.handle(await eventFor(db.runner, lowId), message(1));
    await metrics.flush();
    expect(docs.filter(d => metricNames(d).includes('risk_flag_total'))).toEqual([]);
    expect(docs.filter(d => metricNames(d).includes('risk_decision_total'))).toHaveLength(1);
  });

  it('TC-187-08 a deadlock retry of the flag transaction still counts the flag once', async () => {
    const { metrics, docs } = await collectingMetrics();
    const withMetrics = buildRiskConsumer(source, { metrics, models: registry });
    const { event } = await ac91();
    const record = withMetrics.audit.record.bind(withMetrics.audit);
    const audit = jest
      .spyOn(withMetrics.audit, 'record')
      .mockRejectedValueOnce(Object.assign(new Error('synthetic deadlock'), { code: '40P01' }))
      .mockImplementation(record);
    await withMetrics.consumer.handle(event, message(1));
    await metrics.flush();
    expect(audit).toHaveBeenCalledTimes(2);
    const flags = docs.filter(d => metricNames(d).includes('risk_flag_total'));
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ risk_flag_total: 1 });
  });

  it('TC-204-08 a model that fails counts risk_ml_error_total{Reason} per attempt, is still thrown as a retry and goes to the DLQ at the fifth receive', async () => {
    const { metrics, docs } = await collectingMetrics();
    const withMetrics = buildRiskConsumer(source, {
      metrics,
      models: MlModelRegistry.load('does-not-exist'),
    });
    const { transferId, event } = await ac91();

    const first = withMetrics.consumer.handle(event, message(1));
    await expect(first).rejects.toThrow(/One-score/);
    await expect(first).rejects.not.toBeInstanceOf(PoisonMessageError);
    await expect(withMetrics.consumer.handle(event, message(5))).rejects.toBeInstanceOf(
      PoisonMessageError,
    );
    await metrics.flush();

    const lines = docs.filter(d => metricNames(d).includes('risk_ml_error_total'));
    const withReason = lines.find(d => d.Reason === 'model_missing');
    expect(withReason).toMatchObject({ Role: 'worker', risk_ml_error_total: 2 });
    // Nothing was written and no decision was counted.
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(0);
    expect(docs.filter(d => metricNames(d).includes('risk_decision_total'))).toEqual([]);
    expect(JSON.stringify(docs)).not.toMatch(UUID);
  });

  it('TC-111-11 Redis configuration fallback still increments, and no metric counts a feature read as a Redis fallback', async () => {
    const total = async (name: string) =>
      (await defaultRegister.getSingleMetric(name)?.get())?.values.reduce(
        (sum, value) => sum + value.value,
        0,
      ) ?? 0;
    const configBefore = await total('risk_config_redis_fallback_total');
    const { event } = await ac91();
    await parts.consumer.handle(event, message(1));
    expect(await total('risk_config_redis_fallback_total')).toBeGreaterThan(configBefore);
    // BL-204: `risk_redis_fallback_total` is no longer registered anywhere.
    expect(defaultRegister.getSingleMetric('risk_redis_fallback_total')).toBeUndefined();
  });

  it('TC-111-10 an audit failure rolls back the claim, the decision and the flag', async () => {
    const { transferId, event } = await ac91();
    jest.spyOn(parts.audit, 'record').mockRejectedValueOnce(new Error('audit down'));
    await expect(parts.consumer.handle(event, message(1))).rejects.toThrow('audit down');
    expect(
      await count("processed_events WHERE consumer = 'risk' AND event_id = $1", [event.eventId]),
    ).toBe(0);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(0);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(0);
    // The retry then succeeds and writes everything once.
    await parts.consumer.handle(event, message(2));
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
  });

  it('TC-111-15 the consumer runs as a real dbs_worker login; the worker cannot change a flag or a decision', async () => {
    const PASSWORD = 'role-test-only'; // the same as db-roles.db-spec, so files never fight over it
    await db.runner.query(`ALTER ROLE dbs_worker LOGIN PASSWORD '${PASSWORD}'`);
    const url = new URL(db.url);
    url.username = 'dbs_worker';
    url.password = PASSWORD;
    const worker = await new DataSource({ type: 'postgres', url: url.toString() }).initialize();
    try {
      const { transferId, event } = await ac91();
      await buildRiskConsumer(worker, { models: registry }).consumer.handle(event, message(1));
      expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
      expect(
        await count("audit_log WHERE action = 'fraud.flagged' AND target_id = $1", [transferId]),
      ).toBe(1);
      for (const sql of [
        'UPDATE fraud_flags SET score = 0',
        'DELETE FROM fraud_flags',
        'UPDATE risk_decisions SET rule_score = 0',
        'DELETE FROM risk_decisions',
      ]) {
        await expect(worker.query(sql)).rejects.toMatchObject({ driverError: { code: '42501' } });
      }
    } finally {
      await worker.destroy();
    }
  });
});
