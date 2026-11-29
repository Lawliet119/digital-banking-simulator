import type { TransactionService } from '@database/transaction.service';
import type { MetricsService } from '@common/metrics';
import {
  DeferredCreditSettlementService,
  PENDING_ACCOUNTS_SQL,
} from './deferred-credit-settlement.service';

type Query = (sql: string, params?: unknown[]) => Promise<unknown>;
type SyncQuery = (sql: string, params?: unknown[]) => unknown;

function service(sync: SyncQuery, batchSize = 5000): DeferredCreditSettlementService {
  const query: Query = (sql, params) => Promise.resolve().then(() => sync(sql, params));
  const tx = {
    run: (work: (manager: { query: Query }) => Promise<unknown>) => work({ query }),
  } as unknown as TransactionService;
  const metrics = { registerGauge: () => undefined } as unknown as MetricsService;
  return new DeferredCreditSettlementService(tx, metrics, {
    deferredCredit: { intervalMs: 1000, batchSize },
  } as never);
}

describe('DeferredCreditSettlementService.settleOnce (ADR-17)', () => {
  it('settles every listed account, oldest first, and reports a full batch', async () => {
    const calls: unknown[][] = [];
    const run = service((sql, params) => {
      if (sql === PENDING_ACCOUNTS_SQL) return [{ accountId: 'a' }, { accountId: 'b' }];
      calls.push(params ?? []);
      return [{ settled_count: params?.[0] === 'a' ? 2 : 1 }];
    }, 2);
    expect(await run.settleOnce()).toEqual({ accounts: 2, settled: 3, failed: 0, full: true });
    expect(calls).toEqual([
      ['a', 2],
      ['b', 2],
    ]);
  });

  it('one account that fails does not stop the others', async () => {
    const run = service((sql, params) => {
      if (sql === PENDING_ACCOUNTS_SQL)
        return [{ accountId: 'stuck' }, { accountId: 'b' }, { accountId: 'c' }];
      if (params?.[0] === 'stuck')
        throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      return [{ settled_count: 4 }];
    });
    expect(await run.settleOnce()).toEqual({ accounts: 3, settled: 8, failed: 1, full: false });
  });

  it('a full list of 100 accounts asks to run again at once', async () => {
    const run = service(sql =>
      sql === PENDING_ACCOUNTS_SQL
        ? Array.from({ length: 100 }, (_, i) => ({ accountId: String(i) }))
        : [{ settled_count: 0 }],
    );
    expect(await run.settleOnce()).toMatchObject({ accounts: 100, full: true });
  });
});
