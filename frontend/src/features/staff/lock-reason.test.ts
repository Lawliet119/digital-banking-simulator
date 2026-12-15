import { describe, expect, it } from 'vitest';
import type { Schemas } from '../../api/client';
import { LOCK_REASONS, isLockReason, lockBody } from './lock-reason';

describe('lock reasons (BL-472)', () => {
  it('lists the five codes the lock endpoint knows, the investigation codes first', () => {
    expect(LOCK_REASONS).toEqual([
      'CONFIRMED_FRAUD',
      'SUSPICIOUS_ACTIVITY',
      'COMPLIANCE_HOLD',
      'CUSTOMER_REQUEST',
      'OPERATOR_LOCK',
    ]);
    expect(isLockReason('OPERATOR_UNLOCK')).toBe(false);
    expect(isLockReason('')).toBe(false);
  });

  it('sends the note only when there is one, trimmed', () => {
    const body: Schemas['OperatorAccountLockBodyDto'] = lockBody('CONFIRMED_FRAUD', '  ');
    expect(body).toEqual({ reason: 'CONFIRMED_FRAUD' });
    expect(lockBody('COMPLIANCE_HOLD', ' Hồ sơ 12 ')).toEqual({
      reason: 'COMPLIANCE_HOLD',
      note: 'Hồ sơ 12',
    });
  });
});
