import { cashCountOf, parseCashCount } from './cash-count';

describe('cash count of a counter deposit', () => {
  it('writes one canonical string whatever the order of the notes', () => {
    const canonical = { value: '500000:10,100000:2,1000:5', total: 5_205_000n };
    expect(parseCashCount('500000:10,100000:2,1000:5')).toEqual(canonical);
    expect(parseCashCount('1000:5,500000:10,100000:2')).toEqual(canonical);
  });

  it('counts an amount with the fewest notes, and falls short of one that cannot be counted', () => {
    expect(cashCountOf(888_000n)).toBe(
      '500000:1,200000:1,100000:1,50000:1,20000:1,10000:1,5000:1,2000:1,1000:1',
    );
    expect(parseCashCount(cashCountOf(900_719_925_474_099_000n))?.total).toBe(
      900_719_925_474_099_000n,
    );
    expect(parseCashCount(cashCountOf(1_500n))?.total).toBe(1_000n);
    expect(cashCountOf(999n)).toBe('');
  });

  it('adds very large counts exactly', () => {
    expect(parseCashCount('500000:999999999,1000:1')?.total).toBe(499_999_999_501_000n);
  });

  it.each([
    '',
    '500000',
    '500000:0',
    '500000:-1',
    '500000:1.5',
    '500000:01',
    '500000:1,500000:2',
    '300000:1',
    '500000:1,',
    '500000:1;100000:2',
    ' 500000:1',
    '500000:1234567890123456789',
    `${'500000:1,'.repeat(40)}1000:1`,
  ])('refuses %j', raw => {
    expect(parseCashCount(raw)).toBeNull();
  });
});
