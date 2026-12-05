import { describe, expect, it } from 'vitest';
import { lockableSides } from './flag-lock';

const flag = {
  fromAccountId: 'a',
  toAccountId: 'b',
  fromAccountStatus: 'ACTIVE' as 'ACTIVE' | 'LOCKED' | null,
  toAccountStatus: 'ACTIVE' as 'ACTIVE' | 'LOCKED' | null,
  sameOwner: false,
};

describe('TC-FLAG-LOCK-10 lockableSides', () => {
  it('gives both buttons to two active accounts of two customers', () => {
    expect(lockableSides(flag)).toEqual(['from', 'to']);
  });
  it('gives no button to an account that is already locked', () => {
    expect(lockableSides({ ...flag, toAccountStatus: 'LOCKED' })).toEqual(['from']);
    expect(lockableSides({ ...flag, fromAccountStatus: 'LOCKED' })).toEqual(['to']);
    expect(
      lockableSides({ ...flag, fromAccountStatus: 'LOCKED', toAccountStatus: 'LOCKED' }),
    ).toEqual([]);
  });
  it('gives no button to an account the lock endpoint refuses (no status)', () => {
    expect(lockableSides({ ...flag, fromAccountStatus: null })).toEqual(['to']);
    expect(lockableSides({ ...flag, toAccountStatus: null })).toEqual(['from']);
  });
  it('keeps only the sender button when both accounts are the same customer', () => {
    expect(lockableSides({ ...flag, sameOwner: true })).toEqual(['from']);
  });
  it('hides the button of a side whose id is missing', () => {
    expect(lockableSides({ ...flag, fromAccountId: '' })).toEqual(['to']);
    expect(lockableSides({ ...flag, toAccountId: '' })).toEqual(['from']);
  });
});
