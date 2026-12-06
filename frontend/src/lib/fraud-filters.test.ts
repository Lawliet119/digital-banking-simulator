import { describe, expect, it } from 'vitest';
import {
  activeFilterCount,
  EMPTY_FRAUD_FILTER,
  toFraudQuery,
  type FraudFilterForm,
} from './fraud-filters';

const form = (patch: Partial<FraudFilterForm>): FraudFilterForm => ({
  ...EMPTY_FRAUD_FILTER,
  ...patch,
});
const query = (patch: Partial<FraudFilterForm>) => {
  const result = toFraudQuery(form(patch));
  if (!result.ok) throw new Error(`expected a query, got: ${result.error}`);
  return result.query;
};
const error = (patch: Partial<FraudFilterForm>) => {
  const result = toFraudQuery(form(patch));
  return result.ok ? null : result.error;
};

describe('toFraudQuery', () => {
  it('sends nothing for empty boxes', () => {
    expect(query({})).toEqual({});
    expect(query({ q: '   ', minAmount: '  ' })).toEqual({});
  });

  it('sends each filled box under the name the API takes', () => {
    expect(
      query({
        from: '2026-12-01',
        to: '2026-12-05',
        source: 'DELAYED_ML_V3',
        minAmount: '1.000.000',
        maxAmount: '50000000',
        q: 'Nguyễn',
        graphAlert: '#2',
      }),
    ).toEqual({
      from: '2026-12-01',
      to: '2026-12-05',
      source: 'DELAYED_ML_V3',
      min_amount: '1000000',
      max_amount: '50000000',
      q: 'Nguyễn',
      graph_alert: '2',
    });
  });

  it('takes a graph alert number with or without #, refuses anything else', () => {
    expect(query({ graphAlert: ' 12 ' })).toEqual({ graph_alert: '12' });
    expect(query({ source: 'MODEL' })).toEqual({ source: 'MODEL' });
    for (const bad of ['0', '#0', '02', 'abc', '1.5', '-3'])
      expect(error({ graphAlert: bad })).toBe('Mã đồ thị không hợp lệ.');
  });

  it('allows the same day for both ends and equal amounts', () => {
    expect(query({ from: '2026-12-01', to: '2026-12-01' })).toEqual({
      from: '2026-12-01',
      to: '2026-12-01',
    });
    expect(query({ minAmount: '5', maxAmount: '5' })).toEqual({ min_amount: '5', max_amount: '5' });
    expect(query({ minAmount: '0' })).toEqual({ min_amount: '0' });
  });

  it('refuses a day that does not exist, and a range that runs backwards', () => {
    expect(error({ from: '2026-02-30' })).toBe('Ngày không hợp lệ.');
    expect(error({ to: 'tomorrow' })).toBe('Ngày không hợp lệ.');
    expect(error({ from: '2026-12-05', to: '2026-12-04' })).toMatch(/Từ ngày/);
  });

  it('refuses an amount that is not whole đồng, and min above max', () => {
    for (const bad of ['1,5', '-1', 'abc', '1.5', '1e3', '12.34'])
      expect(error({ minAmount: bad })).toBe('Số tiền không hợp lệ.');
    expect(error({ maxAmount: 'x' })).toBe('Số tiền không hợp lệ.');
    expect(error({ minAmount: '10', maxAmount: '9' })).toMatch(/Từ số tiền/);
    // Above 2^53 the comparison must still be exact.
    expect(error({ minAmount: '9007199254740993', maxAmount: '9007199254740992' })).toMatch(
      /Từ số tiền/,
    );
  });

  it('trims the term, takes the spaces out of a number, and caps the length', () => {
    expect(query({ q: '  Lê Hoàng  ' }).q).toBe('Lê Hoàng');
    expect(query({ q: '1000 0000 0006' }).q).toBe('100000000006');
    expect(query({ q: 'Nguyễn'.normalize('NFD') }).q).toBe('Nguyễn'.normalize('NFC'));
    expect(query({ q: 'a'.repeat(100) }).q).toHaveLength(100);
    expect(error({ q: 'a'.repeat(101) })).toBe('Từ khóa quá dài.');
  });
});

describe('activeFilterCount', () => {
  it('counts the filters in use', () => {
    expect(activeFilterCount({})).toBe(0);
    expect(activeFilterCount({ q: 'an', source: 'RULES' })).toBe(2);
  });
});
