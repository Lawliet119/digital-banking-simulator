import { AccountConcurrencyLimiter } from './account-concurrency.limiter';

const limiter = (max: number) =>
  new AccountConcurrencyLimiter({ transfer: { accountConcurrency: max } } as never);

describe('AccountConcurrencyLimiter (bulkhead)', () => {
  it('lets up to the limit in on one account, then refuses until a slot is released', () => {
    const l = limiter(2);
    const a = l.tryAcquire(['x']);
    const b = l.tryAcquire(['x', 'y']);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(l.tryAcquire(['x'])).toBeUndefined();
    expect(l.inFlightOn('x')).toBe(2);
    a!();
    expect(l.tryAcquire(['x'])).toBeDefined();
  });

  it('takes all ids or none: a full destination leaves the source untouched', () => {
    const l = limiter(1);
    const hot = l.tryAcquire(['fund']);
    expect(l.tryAcquire(['donor', 'fund'])).toBeUndefined();
    expect(l.inFlightOn('donor')).toBe(0);
    hot!();
    expect(l.inFlightOn('fund')).toBe(0);
  });

  it('release is idempotent and a repeated id counts once', () => {
    const l = limiter(1);
    const r = l.tryAcquire(['x', 'x']);
    expect(l.inFlightOn('x')).toBe(1);
    r!();
    r!();
    expect(l.inFlightOn('x')).toBe(0);
    expect(l.tryAcquire(['x'])).toBeDefined();
  });

  it('reads the limit at call time (configuration)', () => {
    const config = { transfer: { accountConcurrency: 1 } };
    const l = new AccountConcurrencyLimiter(config as never);
    expect(l.tryAcquire(['x'])).toBeDefined();
    expect(l.tryAcquire(['x'])).toBeUndefined();
    config.transfer.accountConcurrency = 2;
    expect(l.tryAcquire(['x'])).toBeDefined();
  });
});
