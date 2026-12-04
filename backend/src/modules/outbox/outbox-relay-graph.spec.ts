import { Logger } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import type { SqsClient } from '@libs/sqs';
import { OutboxRelayService } from './outbox-relay.service';

/** The graph queue is optional: its faults must not touch risk scoring or notifications. */
describe('OutboxRelayService graph queue (unit)', () => {
  const events = [1, 2, 3, 4, 5].map(n => ({
    id: String(n),
    event_type: 'TransferCompleted',
    payload: {},
  }));
  const published: unknown[] = [];
  const manager = {
    query: (sql: string, params: unknown[]) => {
      if (sql.startsWith('UPDATE')) published.push(...(params[0] as string[]));
      return Promise.resolve(sql.startsWith('SELECT') ? events : []);
    },
  } as unknown as EntityManager;
  const tx = { run: (fn: (m: EntityManager) => Promise<unknown>) => fn(manager) };
  const relay = (send: jest.Mock) =>
    new OutboxRelayService(
      tx as unknown as TransactionService,
      { send } as unknown as SqsClient,
      {
        riskQueueUrl: 'risk',
        notificationQueueUrl: 'notification',
        graphQueueUrl: 'graph',
      } as never,
    );
  const sentTo = (send: jest.Mock, url: string) =>
    send.mock.calls.filter(call => call[0] === url).length;

  beforeEach(() => {
    published.length = 0;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['timeout', new Error('timeout')],
    ['403', Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } })],
  ])('a %s of the graph queue leaves every event published once', async (_name, error) => {
    const send = jest.fn((url: string) =>
      url === 'graph' ? Promise.reject(error) : Promise.resolve(),
    );
    expect(await relay(send).relayOnce()).toEqual({ published: 5 });
    expect(published).toEqual(['1', '2', '3', '4', '5']);
    expect([sentTo(send, 'risk'), sentTo(send, 'notification')]).toEqual([5, 5]);
    // One failed attempt per batch: a hanging queue must not eat the batch's time budget.
    expect(sentTo(send, 'graph')).toBe(1);
  });

  it('a healthy graph queue gets a copy of every transfer', async () => {
    const send = jest.fn(() => Promise.resolve());
    await relay(send).relayOnce();
    expect(sentTo(send, 'graph')).toBe(5);
  });
});
