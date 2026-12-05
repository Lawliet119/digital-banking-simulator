import { installSilentRootLogger } from '../support/silent-root-logger';
import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { assertEvent } from '@common/events';
import { TransactionService } from '@database/transaction.service';
import { SqsClient } from '@libs/sqs';
import { AccountHolderReader } from '@modules/accounts';
import { AuditService } from '@modules/audit';
import { OutboxRelayService } from '@modules/outbox';
import { GraphAlertsHttpService } from '@modules/risk/graph-alerts-http.service';
import { GraphSyncConsumer } from '@modules/risk/graph/graph-sync.consumer';
import { Neo4jGraphClient } from '@modules/risk/graph/neo4j/neo4j-client';
import { clearGraph, countGraph } from '@modules/risk/graph/neo4j/neo4j-loader';
import { startElasticMqContainer, type StartedElasticMq } from '../support/elasticmq.container';
import { startNeo4jContainer, type StartedNeo4j } from '../support/neo4j.container';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { TransferFixture } from '../support/transfer-facts-fixture';

installSilentRootLogger();

const SYSTEM = '00000000-0000-4000-8000-000000000001';

/**
 * Graph layer G4 on real PostgreSQL 17 + ElasticMQ + Neo4j 5.26 Community:
 * - OutboxRelayService fans out `TransferCompleted` to `graph-events` when configured
 * - GraphSyncConsumer filters DEPOSIT and sameOwner, syncs edges to Neo4j, and persists alerts in `graph_alerts`
 * - Duplicate delivery is idempotent (processed_events + alert dedup)
 * - Operator reviews alert once via append-only `graph_alert_reviews` (second review -> 409)
 * - Failure isolation (AC #7): Neo4j stopped does not affect PostgreSQL or outbox relay
 */
describe('graph layer G4: graph-sync consumer and graph_alerts review (PostgreSQL + ElasticMQ + Neo4j)', () => {
  jest.setTimeout(240_000);

  let mq: StartedElasticMq;
  let neo: StartedNeo4j;
  let db: TempDatabase;
  let source: DataSource;
  let sqs: SqsClient;
  let relay: OutboxRelayService;
  let consumer: GraphSyncConsumer;
  let alertsService: GraphAlertsHttpService;
  let graphQueueUrl: string;
  let neoStopped = false;
  const oldKey = process.env.AWS_ACCESS_KEY_ID;
  const oldSecret = process.env.AWS_SECRET_ACCESS_KEY;

  beforeAll(async () => {
    process.env.AWS_ACCESS_KEY_ID = 'local';
    process.env.AWS_SECRET_ACCESS_KEY = 'local';
    [mq, neo, db] = await Promise.all([
      startElasticMqContainer(),
      startNeo4jContainer(),
      createTempDatabase(),
    ]);
    await migrate(db.url);
    source = await new DataSource({ type: 'postgres', url: db.url }).initialize();

    const riskQueueUrl = `${mq.endpoint}/000000000000/risk-events`;
    const notificationQueueUrl = `${mq.endpoint}/000000000000/notification-events`;
    graphQueueUrl = `${mq.endpoint}/000000000000/graph-events`;

    const sqsCfg = {
      region: 'us-east-1',
      endpoint: mq.endpoint,
      riskQueueUrl,
      notificationQueueUrl,
      graphQueueUrl,
    };
    const neoCfg = {
      enabled: true,
      uri: neo.uri,
      user: neo.user,
      password: neo.password,
      database: 'neo4j',
    };
    sqs = new SqsClient(sqsCfg);
    const tx = new TransactionService(source, {
      lockTimeoutMs: 2000,
      statementTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10000,
    } as never);
    relay = new OutboxRelayService(tx, sqs, sqsCfg);
    consumer = new GraphSyncConsumer(tx, sqs, sqsCfg, neoCfg, source);
    alertsService = new GraphAlertsHttpService(tx, new AuditService(tx), new AccountHolderReader());
  });

  afterAll(async () => {
    await consumer?.beforeApplicationShutdown();
    sqs?.onApplicationShutdown();
    await source?.destroy();
    await db?.drop();
    await mq?.stop();
    if (!neoStopped) await neo?.stop();
    if (oldKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
    else process.env.AWS_ACCESS_KEY_ID = oldKey;
    if (oldSecret === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
    else process.env.AWS_SECRET_ACCESS_KEY = oldSecret;
  });

  async function enqueueTransferEvent(payload: Record<string, unknown>): Promise<void> {
    assertEvent(payload);
    await db.runner.query(
      `INSERT INTO outbox_events(event_id, event_type, aggregate_id, payload, correlation_id)
       VALUES ($1, 'TransferCompleted', $2, $3::jsonb, $4)`,
      [payload.eventId, payload.transferId, JSON.stringify(payload), payload.correlationId],
    );
  }

  it('TC-G4-01 syncs valid transfers through outbox -> SQS -> Neo4j, ignores DEPOSIT/sameOwner, and records 1 LAYERING_CYCLE alert', async () => {
    const fx = new TransferFixture(db.runner);
    const [a, b, c] = await fx.accounts(3);
    const [{ customer_id: custA }] = (await db.runner.query(
      'SELECT customer_id FROM accounts WHERE id = $1',
      [a],
    )) as { customer_id: string }[];
    const [aSecond] = await fx.accounts(1, { customerId: custA });

    const t1 = await fx.transfer({
      from: a,
      to: b,
      amount: '1000000',
      at: '2026-11-10T00:00:00.000000Z',
    });
    const t2 = await fx.transfer({
      from: b,
      to: c,
      amount: '980000',
      at: '2026-11-10T02:00:00.000000Z',
    });
    const t3 = await fx.transfer({
      from: c,
      to: a,
      amount: '960000',
      at: '2026-11-10T05:00:00.000000Z',
    });
    const sameOwn = await fx.transfer({
      from: a,
      to: aSecond,
      amount: '500000',
      at: '2026-11-10T06:00:00.000000Z',
    });
    const dep = await fx.transfer({
      from: SYSTEM,
      to: b,
      type: 'DEPOSIT',
      amount: '1000000',
      at: '2026-11-10T06:05:00.000000Z',
    });

    const u1 = randomUUID();
    const u2 = randomUUID();
    const makePayload = (
      tx: { id: string; from: string; to: string; at: string },
      type: 'TRANSFER' | 'DEPOSIT',
      sameOwner: boolean,
      amount: string,
    ) => ({
      eventId: randomUUID(),
      eventType: 'TransferCompleted',
      occurredAt: tx.at,
      correlationId: randomUUID(),
      transferId: tx.id,
      type,
      fromAccountId: tx.from,
      toAccountId: tx.to,
      fromUserId: type === 'DEPOSIT' ? null : u1,
      toUserId: u2,
      sameOwner,
      amount,
      fromBalanceBefore: '5000000',
      fromAccountCreatedAt: '2026-01-01T00:00:00.000Z',
      toAccountCreatedAt: '2026-01-01T00:00:00.000Z',
    });

    const p3 = makePayload(t3, 'TRANSFER', false, '960000');
    const orderedEvents = [
      makePayload(t1, 'TRANSFER', false, '1000000'),
      makePayload(t2, 'TRANSFER', false, '980000'),
      p3,
      makePayload(sameOwn, 'TRANSFER', true, '500000'),
      makePayload(dep, 'DEPOSIT', false, '1000000'),
    ];
    for (const ev of orderedEvents) {
      await enqueueTransferEvent(ev);
      const relayed = await relay.relayOnce();
      expect(relayed.published).toBe(1);
      const batch = await consumer.consumeOnce(1);
      expect(batch).toHaveLength(1);
      expect(batch[0].status).toBe('acknowledged');
    }

    // Only the 3 real customer-to-customer transfers exist in Neo4j.
    const verifyClient = await Neo4jGraphClient.connect({
      uri: neo.uri,
      user: neo.user,
      password: neo.password,
    });
    try {
      expect(await countGraph(verifyClient)).toEqual({ nodes: 3, edges: 3 });
    } finally {
      await verifyClient.close();
    }

    // Exactly 1 LAYERING_CYCLE alert recorded in PostgreSQL.
    const [operator] = (await db.runner.query(
      'INSERT INTO users(cognito_sub) VALUES($1) RETURNING id',
      [randomUUID()],
    )) as { id: string }[];
    const list1 = await alertsService.list({ limit: 20 }, operator.id, randomUUID());
    expect(list1.items).toHaveLength(1);
    expect(list1.items[0]).toMatchObject({
      pattern: 'LAYERING_CYCLE',
      status: 'OPEN',
    });
    expect(list1.items[0]).not.toHaveProperty('score');
    expect(list1.counts).toEqual({ open: 1, reviewed: 0, dismissed: 0 });

    // Re-delivering t3 with a new eventId does not duplicate the alert.
    await sqs.send(graphQueueUrl, JSON.stringify({ ...p3, eventId: randomUUID() }), {
      eventType: 'TransferCompleted',
    });
    await consumer.consumeOnce(1);
    const list2 = await alertsService.list({ limit: 20 }, operator.id, randomUUID());
    expect(list2.items).toHaveLength(1);

    // Operator reviews the alert once; effective status updates while graph_alerts stays append-only.
    const alertId = list2.items[0].id;
    const reviewed = await alertsService.review(
      alertId,
      { status: 'REVIEWED', note: 'Confirmed cycle' },
      operator.id,
      randomUUID(),
    );
    expect(reviewed.status).toBe('REVIEWED');

    const afterReview = await alertsService.list({ limit: 20 }, operator.id, randomUUID());
    expect(afterReview.items[0]).toMatchObject({
      id: alertId,
      status: 'REVIEWED',
      reviewedBy: operator.id,
      reviewNote: 'Confirmed cycle',
    });
    expect(afterReview.counts).toEqual({ open: 0, reviewed: 1, dismissed: 0 });

    // Second review is rejected with 409 Conflict.
    await expect(
      alertsService.review(alertId, { status: 'DISMISSED' }, operator.id, randomUUID()),
    ).rejects.toThrow(ConflictException);
  });

  it('a Neo4j that lost its data while the worker kept running is reloaded by the next event', async () => {
    const client = await Neo4jGraphClient.connect({
      uri: neo.uri,
      user: neo.user,
      password: neo.password,
    });
    try {
      await clearGraph(client);
      const fx = new TransferFixture(db.runner);
      const [x, y] = await fx.accounts(2);
      const t = await fx.transfer({
        from: x,
        to: y,
        amount: '100000',
        at: '2026-11-10T12:00:00.000000Z',
      });
      await enqueueTransferEvent({
        eventId: randomUUID(),
        eventType: 'TransferCompleted',
        occurredAt: t.at,
        correlationId: randomUUID(),
        transferId: t.id,
        type: 'TRANSFER',
        fromAccountId: x,
        toAccountId: y,
        fromUserId: randomUUID(),
        toUserId: randomUUID(),
        sameOwner: false,
        amount: '100000',
        fromBalanceBefore: '5000000',
        fromAccountCreatedAt: '2026-01-01T00:00:00.000Z',
        toAccountCreatedAt: '2026-01-01T00:00:00.000Z',
      });
      await relay.relayOnce();
      await consumer.consumeOnce(1);
      const [{ n }] = await source.query<{ n: number }[]>(
        'SELECT count(*)::int AS n FROM v_graph_edges',
      );
      expect(n).toBeGreaterThan(1);
      expect((await countGraph(client)).edges).toBe(n);
    } finally {
      await client.close();
    }
  });

  it('TC-G4-02 isolation (AC #7): stopping Neo4j does not affect PostgreSQL or OutboxRelayService', async () => {
    await neo.stop();
    neoStopped = true;
    const fx = new TransferFixture(db.runner);
    const [x, y] = await fx.accounts(2);
    const t = await fx.transfer({
      from: x,
      to: y,
      amount: '100000',
      at: '2026-11-11T00:00:00.000000Z',
    });
    await enqueueTransferEvent({
      eventId: randomUUID(),
      eventType: 'TransferCompleted',
      occurredAt: t.at,
      correlationId: randomUUID(),
      transferId: t.id,
      type: 'TRANSFER',
      fromAccountId: x,
      toAccountId: y,
      fromUserId: randomUUID(),
      toUserId: randomUUID(),
      sameOwner: false,
      amount: '100000',
      fromBalanceBefore: '5000000',
      fromAccountCreatedAt: '2026-01-01T00:00:00.000Z',
      toAccountCreatedAt: '2026-01-01T00:00:00.000Z',
    });

    // Outbox relay still publishes normally even though Neo4j is stopped.
    const relayed = await relay.relayOnce();
    expect(relayed.published).toBe(1);

    // GraphSyncConsumer reports the Neo4j failure cleanly on its own queue without crashing.
    const batch = await consumer.consumeOnce(1);
    expect(batch).toHaveLength(1);
    expect(batch[0].status).toBe('failed');
  });
});
