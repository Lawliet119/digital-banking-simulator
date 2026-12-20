import { Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import type { BatchEntry, SqsClient } from '@libs/sqs';
import { OutboxRelayService } from './outbox-relay.service';

interface Row {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
}
const transfers = (n: number, payload: Record<string, unknown> = {}, from = 1): Row[] =>
  Array.from({ length: n }, (_, i) => ({
    id: String(from + i),
    event_type: 'TransferCompleted',
    payload: { ...payload },
  }));

function relayOver(rows: Row[], sqs: { send: jest.Mock; sendBatch: jest.Mock }) {
  const published: string[] = [];
  const manager = {
    query: (sql: string, params: unknown[]) => {
      if (sql.startsWith('UPDATE')) published.push(...(params[0] as string[]));
      return Promise.resolve(sql.startsWith('SELECT') ? rows : []);
    },
  } as unknown as EntityManager;
  const tx = { run: (fn: (m: EntityManager) => Promise<unknown>) => fn(manager) };
  const relay = new OutboxRelayService(
    tx as unknown as TransactionService,
    sqs as unknown as SqsClient,
    {
      riskQueueUrl: 'risk',
      notificationQueueUrl: 'notification',
      graphQueueUrl: 'graph',
    } as never,
  );
  return { relay, published };
}

/** A queue that confirms every entry. */
const healthy = () => ({
  send: jest.fn(() => Promise.resolve()),
  sendBatch: jest.fn((_url: string, entries: BatchEntry[]) =>
    Promise.resolve(entries.map(e => e.id)),
  ),
});
const batchesTo = (sqs: ReturnType<typeof healthy>, url: string) =>
  sqs.sendBatch.mock.calls.filter(call => call[0] === url);
const singlesTo = (sqs: ReturnType<typeof healthy>, url: string) =>
  (sqs.send.mock.calls as unknown as string[][]).filter(call => call[0] === url);
const ids = (rows: Row[]) => rows.map(r => r.id);

describe('OutboxRelayService donation routing (ADR-17)', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('sends a donation to the notification queue only', async () => {
    const rows = transfers(1, { deferredCredit: true });
    const sqs = healthy();
    const { relay, published } = relayOver(rows, sqs);
    await relay.relayOnce();
    expect(singlesTo(sqs, 'notification')).toHaveLength(1);
    expect(sqs.send).toHaveBeenCalledTimes(1);
    expect(sqs.sendBatch).not.toHaveBeenCalled();
    expect(published).toEqual(['1']);
  });

  it('still sends an ordinary transfer to risk, notification and graph', async () => {
    const sqs = healthy();
    await relayOver(transfers(1), sqs).relay.relayOnce();
    expect((sqs.send.mock.calls as unknown as string[][]).map(c => c[0])).toEqual([
      'risk',
      'notification',
      'graph',
    ]);
  });
});

describe('OutboxRelayService batch send', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('sends donations in batches of ten and nothing one by one', async () => {
    const rows = transfers(25, { deferredCredit: true });
    const sqs = healthy();
    const { relay, published } = relayOver(rows, sqs);
    expect(await relay.relayOnce()).toEqual({ published: 25 });
    expect(batchesTo(sqs, 'notification').map(c => c[1].length)).toEqual([10, 10, 5]);
    expect(sqs.sendBatch).toHaveBeenCalledTimes(3);
    expect(sqs.send).not.toHaveBeenCalled();
    expect(published).toEqual(ids(rows));
  });

  it('batches each queue of a mixed chunk, and keeps donations out of risk and graph', async () => {
    const rows = [...transfers(3, { deferredCredit: true }), ...transfers(2, {}, 4)];
    const sqs = healthy();
    await relayOver(rows, sqs).relay.relayOnce();
    const entryIds = (url: string) => batchesTo(sqs, url).flatMap(c => c[1].map(e => e.id));
    expect(entryIds('notification')).toEqual(['1', '2', '3', '4', '5']);
    expect(entryIds('risk')).toEqual(['4', '5']);
    expect(entryIds('graph')).toEqual(['4', '5']);
    expect(sqs.send).not.toHaveBeenCalled();
  });

  it('carries the body and the attributes of each event', async () => {
    const rows = transfers(2, { deferredCredit: true, correlationId: 'c-1' });
    const sqs = healthy();
    await relayOver(rows, sqs).relay.relayOnce();
    expect(batchesTo(sqs, 'notification')[0][1][0]).toEqual({
      id: '1',
      body: JSON.stringify(rows[0].payload),
      attributes: { eventType: 'TransferCompleted', correlationId: 'c-1' },
    });
  });

  it('retries one by one only what a batch did not confirm', async () => {
    const rows = transfers(3, { deferredCredit: true });
    const sqs = healthy();
    sqs.sendBatch.mockImplementation((_url: string, entries: BatchEntry[]) =>
      Promise.resolve(entries.map(e => e.id).filter(id => id !== '2')),
    );
    const { relay, published } = relayOver(rows, sqs);
    expect(await relay.relayOnce()).toEqual({ published: 3 });
    expect(sqs.send).toHaveBeenCalledTimes(1);
    expect(published).toEqual(['1', '2', '3']);
  });

  it('gives up on batching for the run when a batch call fails, and goes one by one', async () => {
    const rows = transfers(25, { deferredCredit: true });
    const sqs = healthy();
    sqs.sendBatch.mockRejectedValue(new Error('socket hang up'));
    const { relay, published } = relayOver(rows, sqs);
    expect(await relay.relayOnce()).toEqual({ published: 25 });
    expect(sqs.sendBatch).toHaveBeenCalledTimes(1);
    expect(sqs.send).toHaveBeenCalledTimes(25);
    expect(published).toEqual(ids(rows));
  });

  it('a failing graph batch delays no event and is not retried one by one', async () => {
    const rows = transfers(25);
    const sqs = healthy();
    sqs.sendBatch.mockImplementation((url: string, entries: BatchEntry[]) =>
      url === 'graph'
        ? Promise.reject(new Error('timeout'))
        : Promise.resolve(entries.map(e => e.id)),
    );
    const { relay, published } = relayOver(rows, sqs);
    expect(await relay.relayOnce()).toEqual({ published: 25 });
    expect(batchesTo(sqs, 'graph')).toHaveLength(1);
    expect(sqs.send).not.toHaveBeenCalled();
    expect(published).toEqual(ids(rows));
  });

  it('leaves a large event out of the batch, so one batch never passes the SQS size limit', async () => {
    const rows = [
      ...transfers(1, { deferredCredit: true, extra: 'x'.repeat(30_000) }),
      ...transfers(2, { deferredCredit: true }, 2),
    ];
    const sqs = healthy();
    const { relay, published } = relayOver(rows, sqs);
    await relay.relayOnce();
    expect(batchesTo(sqs, 'notification')[0][1].map(e => e.id)).toEqual(['2', '3']);
    expect(sqs.send).toHaveBeenCalledTimes(1);
    expect(published).toEqual(['1', '2', '3']);
  });
});
