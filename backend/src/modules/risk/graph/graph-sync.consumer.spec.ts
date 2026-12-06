import type { QueryResult, RecordShape } from 'neo4j-driver';
import type { DataSource, EntityManager } from 'typeorm';
import type { DomainEvent } from '@common/events';
import type { TransactionService } from '@database/transaction.service';
import type { SqsClient } from '@libs/sqs';
import { GraphSyncConsumer } from './graph-sync.consumer';
import type { GraphQueryRunner } from './neo4j/neo4j-client';

type TransferCompletedEvent = Extract<DomainEvent, { eventType: 'TransferCompleted' }>;

const TX_1 = '20000000-0000-4000-8000-000000000001';
const A = '10000000-0000-4000-8000-000000000001';
const B = '10000000-0000-4000-8000-000000000002';
const C = '10000000-0000-4000-8000-000000000003';

function baseTransferEvent(
  overrides: Partial<TransferCompletedEvent> = {},
): TransferCompletedEvent {
  return {
    eventId: '30000000-0000-4000-8000-000000000001',
    eventType: 'TransferCompleted',
    occurredAt: '2026-12-01T00:00:00.000Z',
    correlationId: '40000000-0000-4000-8000-000000000001',
    transferId: TX_1,
    type: 'TRANSFER',
    fromAccountId: A,
    toAccountId: B,
    fromUserId: '50000000-0000-4000-8000-000000000001',
    toUserId: '50000000-0000-4000-8000-000000000002',
    sameOwner: false,
    amount: '1000000',
    ...overrides,
  } as TransferCompletedEvent;
}

class FakeNeo4j implements GraphQueryRunner {
  readonly writes: string[] = [];
  readonly reads: string[] = [];
  closed = false;
  failWrite = false;
  passThroughRows: Record<string, unknown>[] = [];
  edgeCount = 1;
  /** Error code of the alert-rule reads (not the edge count), to act out a Neo4j timeout (BL-458). */
  alertReadError?: string;

  runSchema(): Promise<void> {
    return Promise.resolve();
  }

  runRead<T extends RecordShape = RecordShape>(cypher: string): Promise<QueryResult<T>> {
    this.reads.push(cypher);
    if (cypher.includes('count(r)'))
      return Promise.resolve({
        records: [{ get: () => this.edgeCount }],
      } as unknown as QueryResult<T>);
    if (this.alertReadError && !cypher.includes('count('))
      return Promise.reject(Object.assign(new Error('read failed'), { code: this.alertReadError }));
    const rows =
      cypher.includes('PASS_THROUGH') || cypher.includes('$maxMs') ? this.passThroughRows : [];
    return Promise.resolve({
      records: rows.map(row => ({ get: (k: string) => row[k] })),
    } as unknown as QueryResult<T>);
  }

  runWrite<T extends RecordShape = RecordShape>(cypher: string): Promise<QueryResult<T>> {
    this.writes.push(cypher);
    if (this.failWrite) return Promise.reject(new Error('Neo4j down'));
    return Promise.resolve({ records: [] } as unknown as QueryResult<T>);
  }

  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

describe('graph layer G4: GraphSyncConsumer (unit)', () => {
  const tx = {} as TransactionService;
  const sqs = {} as SqsClient;

  function makeConsumer(opts: {
    neo4jEnabled?: boolean;
    graphQueueUrl?: string;
    viewRows?: unknown[];
    fakeNeo?: FakeNeo4j;
  }) {
    const db = {
      query: jest.fn().mockResolvedValue(opts.viewRows ?? []),
    } as unknown as DataSource;
    const neo = opts.fakeNeo ?? new FakeNeo4j();
    const consumer = new GraphSyncConsumer(
      tx,
      sqs,
      {
        region: 'ap-southeast-1',
        endpoint: undefined,
        riskQueueUrl: 'http://q/risk',
        notificationQueueUrl: 'http://q/notif',
        graphQueueUrl: opts.graphQueueUrl,
      },
      {
        enabled: opts.neo4jEnabled ?? true,
        uri: 'bolt://localhost:7687',
        user: 'neo4j',
        password: 'pw',
        database: 'neo4j',
      },
      db,
      () => Promise.resolve(neo),
    );
    return { consumer, db, neo };
  }

  it('TC-G4-U01 stays disabled when NEO4J_URI or SQS_GRAPH_QUEUE_URL is unset', () => {
    const noNeo = makeConsumer({ neo4jEnabled: false, graphQueueUrl: 'http://q/graph' });
    const noQueue = makeConsumer({ neo4jEnabled: true, graphQueueUrl: undefined });
    const both = makeConsumer({ neo4jEnabled: true, graphQueueUrl: 'http://q/graph' });

    expect(
      (noNeo.consumer as unknown as { queueUrl(): string | undefined }).queueUrl(),
    ).toBeUndefined();
    expect(
      (noQueue.consumer as unknown as { queueUrl(): string | undefined }).queueUrl(),
    ).toBeUndefined();
    expect((both.consumer as unknown as { queueUrl(): string | undefined }).queueUrl()).toBe(
      'http://q/graph',
    );
  });

  it('TC-G4-U02 skips DEPOSIT and sameOwner transfers without touching PostgreSQL or Neo4j', async () => {
    const { consumer, db, neo } = makeConsumer({ graphQueueUrl: 'http://q/graph' });
    const prepare = (e: TransferCompletedEvent) =>
      (
        consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<{ skip: boolean }> }
      ).prepare(e);

    expect(await prepare(baseTransferEvent({ type: 'DEPOSIT' }))).toEqual({ skip: true });
    expect(await prepare(baseTransferEvent({ sameOwner: true }))).toEqual({ skip: true });
    expect(db.query).not.toHaveBeenCalled();
    expect(neo.writes).toHaveLength(0);
  });

  it('TC-G4-U03 skips transfers excluded by v_graph_edges (e.g. donation fund accounts)', async () => {
    const { consumer, db, neo } = makeConsumer({ graphQueueUrl: 'http://q/graph', viewRows: [] });
    const prepare = (e: TransferCompletedEvent) =>
      (
        consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<{ skip: boolean }> }
      ).prepare(e);

    expect(await prepare(baseTransferEvent())).toEqual({ skip: true });
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(neo.writes).toHaveLength(0);
  });

  it('reloads the graph from PostgreSQL when Neo4j comes up empty (restart without a volume)', async () => {
    const fakeNeo = new FakeNeo4j();
    fakeNeo.edgeCount = 0;
    const { consumer, db } = makeConsumer({
      graphQueueUrl: 'http://q/graph',
      fakeNeo,
      viewRows: [
        {
          transfer_id: TX_1,
          from_account: A,
          to_account: B,
          amount: '1000000',
          at_ms: '1',
          total: '0',
        },
      ],
    });
    await (
      consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<unknown> }
    ).prepare(baseTransferEvent());
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('LIMIT $3'), [null, null, 2000]);
    expect(fakeNeo.writes).toHaveLength(2); // the reload, then the edge of this event
  });

  describe('WORKER_JOBS (BL-460)', () => {
    const OLD_ENV = { ...process.env };
    afterEach(() => {
      process.env = { ...OLD_ENV };
    });

    function startsPolling(jobs: string | undefined): boolean {
      process.env.APP_ROLE = 'worker';
      if (jobs === undefined) delete process.env.WORKER_JOBS;
      else process.env.WORKER_JOBS = jobs;
      const { consumer } = makeConsumer({ graphQueueUrl: 'http://q/graph' });
      const loop = (consumer as unknown as { loop: { start: () => void } }).loop;
      const start = jest.spyOn(loop, 'start').mockImplementation(() => undefined);
      consumer.onApplicationBootstrap();
      return start.mock.calls.length > 0;
    }

    it('TC-460-06 the graph consumer polls only in a worker that runs the graph job', () => {
      expect(startsPolling('graph')).toBe(true);
      expect(startsPolling('core,graph')).toBe(true);
      expect(startsPolling(undefined)).toBe(true);
      expect(startsPolling('core')).toBe(false);
    });
  });

  it('TC-458-08 an alert rule stopped by the Neo4j read timeout skips the alerts, keeps the edge, does not redeliver', async () => {
    const fakeNeo = new FakeNeo4j();
    fakeNeo.alertReadError = 'Neo.ClientError.Transaction.TransactionTimedOutClientConfiguration';
    const { consumer, neo } = makeConsumer({
      graphQueueUrl: 'http://q/graph',
      fakeNeo,
      viewRows: [
        {
          transfer_id: TX_1,
          from_account: A,
          to_account: B,
          amount: '1000000',
          at_ms: '1767225600000',
        },
      ],
    });
    const event = baseTransferEvent();
    const prepared = await (
      consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<unknown> }
    ).prepare(event);
    expect(neo.writes).toHaveLength(1); // the edge is in the graph
    expect(neo.closed).toBe(false);

    const manager = { query: jest.fn().mockResolvedValue([]) } as unknown as EntityManager;
    await (
      consumer as unknown as {
        apply(ev: TransferCompletedEvent, mgr: EntityManager, prep: unknown): Promise<void>;
      }
    ).apply(event, manager, prepared);
    expect(manager.query).not.toHaveBeenCalled();
  });

  it('TC-458-09 any other alert read error still fails the event so it is redelivered', async () => {
    const fakeNeo = new FakeNeo4j();
    fakeNeo.alertReadError = 'ServiceUnavailable';
    const { consumer } = makeConsumer({
      graphQueueUrl: 'http://q/graph',
      fakeNeo,
      viewRows: [
        {
          transfer_id: TX_1,
          from_account: A,
          to_account: B,
          amount: '1000000',
          at_ms: '1767225600000',
        },
      ],
    });
    await expect(
      (consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<unknown> }).prepare(
        baseTransferEvent(),
      ),
    ).rejects.toThrow('read failed');
  });

  it('TC-G4-U04 upserts valid edge to Neo4j and persists detected alerts in apply()', async () => {
    const fakeNeo = new FakeNeo4j();
    fakeNeo.passThroughRows = [
      {
        accounts: [A, B, C],
        transferIds: [TX_1, '20000000-0000-4000-8000-000000000002'],
      },
    ];
    const { consumer, neo } = makeConsumer({
      graphQueueUrl: 'http://q/graph',
      fakeNeo,
      viewRows: [
        {
          transfer_id: TX_1,
          from_account: A,
          to_account: B,
          amount: '1000000',
          at_ms: '1767225600000',
        },
      ],
    });

    const event = baseTransferEvent();
    const prepared = await (
      consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<unknown> }
    ).prepare(event);
    expect(neo.writes).toHaveLength(1);

    const manager = { query: jest.fn().mockResolvedValue([]) } as unknown as EntityManager;
    await (
      consumer as unknown as {
        apply(ev: TransferCompletedEvent, mgr: EntityManager, prep: unknown): Promise<void>;
      }
    ).apply(event, manager, prepared);

    // One statement per alert, and no table-wide lock before it (BL-457).
    expect(manager.query).toHaveBeenCalledTimes(1);
    const [sql, params] = (manager.query as jest.Mock).mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('ON CONFLICT DO NOTHING');
    expect(sql).not.toContain('advisory');
    expect(params).toEqual([
      'PASS_THROUGH',
      [A, B, C],
      [TX_1, '20000000-0000-4000-8000-000000000002'],
      40,
    ]);
  });

  it('TC-G4-U05 resets cached Neo4j client on write failure so next delivery reconnects', async () => {
    const fakeNeo = new FakeNeo4j();
    fakeNeo.failWrite = true;
    const { consumer } = makeConsumer({
      graphQueueUrl: 'http://q/graph',
      fakeNeo,
      viewRows: [
        {
          transfer_id: TX_1,
          from_account: A,
          to_account: B,
          amount: '1000000',
          at_ms: '1767225600000',
        },
      ],
    });

    await expect(
      (consumer as unknown as { prepare(ev: TransferCompletedEvent): Promise<unknown> }).prepare(
        baseTransferEvent(),
      ),
    ).rejects.toThrow('Neo4j down');
    expect(fakeNeo.closed).toBe(true);
  });

  it('deduplicates concurrent getClient() calls across a batch so schema DDL never races', async () => {
    const fakeNeo = new FakeNeo4j();
    let schemaCalls = 0;
    fakeNeo.runSchema = async () => {
      schemaCalls += 1;
      await new Promise(r => setTimeout(r, 15));
    };
    let connects = 0;
    const db = {
      query: jest.fn().mockResolvedValue([
        {
          transfer_id: TX_1,
          from_account: A,
          to_account: B,
          amount: '1000000',
          at_ms: '1767225600000',
        },
      ]),
    } as unknown as DataSource;
    const consumer = new GraphSyncConsumer(
      tx,
      sqs,
      {
        region: 'ap-southeast-1',
        endpoint: undefined,
        riskQueueUrl: 'http://q/risk',
        notificationQueueUrl: 'http://q/notif',
        graphQueueUrl: 'http://q/graph',
      },
      {
        enabled: true,
        uri: 'bolt://localhost:7687',
        user: 'neo4j',
        password: 'pw',
        database: 'neo4j',
      },
      db,
      async () => {
        connects += 1;
        await new Promise(r => setTimeout(r, 10));
        return fakeNeo;
      },
    );
    const prepare = (ev: TransferCompletedEvent) =>
      (consumer as unknown as { prepare(e: TransferCompletedEvent): Promise<unknown> }).prepare(ev);
    await Promise.all([
      prepare(baseTransferEvent()),
      prepare(baseTransferEvent()),
      prepare(baseTransferEvent()),
    ]);
    expect(connects).toBe(1);
    expect(schemaCalls).toBe(3); // exactly one ensureGraphSchema run (3 DDL statements), not 3x3
  });
});
