import { describe, expect, it } from 'vitest';
import {
  accountNumberError,
  cleanAccountNumber,
  groupAccountNumber,
  isAccountNumber,
} from './account-number';

describe('account numbers', () => {
  it('keeps only digits from what was typed or pasted', () => {
    expect(cleanAccountNumber(' 1000 0000 0044 ')).toBe('100000000044');
    expect(cleanAccountNumber('1000.0000.0044')).toBe('100000000044');
    expect(cleanAccountNumber('abc')).toBe('');
  });

  it('accepts exactly twelve digits', () => {
    expect(isAccountNumber('100000000044')).toBe(true);
    expect(isAccountNumber('10000000004')).toBe(false);
    expect(isAccountNumber('1000000000441')).toBe(false);
  });

  it('warns with the count while the number is short or long, and says nothing when empty or complete', () => {
    expect(accountNumberError('')).toBeUndefined();
    expect(accountNumberError('100000000044')).toBeUndefined();
    expect(accountNumberError('10000000004')).toBe('Số tài khoản gồm 12 chữ số (đang có 11).');
    expect(accountNumberError('1000000000441')).toBe('Số tài khoản gồm 12 chữ số (đang có 13).');
  });

  it('groups a complete number by four and leaves anything else alone', () => {
    expect(groupAccountNumber('100000000044')).toBe('1000 0000 0044');
    expect(groupAccountNumber('12345')).toBe('12345');
  });
});
