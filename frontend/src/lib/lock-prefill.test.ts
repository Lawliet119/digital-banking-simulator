import { describe, expect, it } from 'vitest';
import { lockPrefill } from './lock-prefill';

const FIELDS = [
  { key: 'accountNumber', type: 'account_number' },
  {
    key: 'reason',
    type: 'select',
    options: ['customer_report', 'police_request', 'fraud_flag', 'aml', 'other'],
  },
  { key: 'fraudFlag', type: 'fraud_flag' },
  { key: 'graphAlert', type: 'graph_alert' },
  { key: 'checker', type: 'staff' },
  { key: 'note', type: 'text' },
] as Parameters<typeof lockPrefill>[0];

describe('lockPrefill', () => {
  it('TC-LP-01 names only the account when the screen has no reason', () => {
    expect(lockPrefill(FIELDS, { accountNumber: '100000000018' })).toEqual({
      accountNumber: '100000000018',
    });
  });

  it('TC-LP-02 fills the reason and the alert from a money-laundering alert', () => {
    expect(
      lockPrefill(FIELDS, { accountNumber: '100000000019', reason: 'aml', graphAlert: '1' }),
    ).toEqual({ accountNumber: '100000000019', reason: 'aml', graphAlert: '1' });
  });

  it('TC-LP-03 fills the reason and the flag from a fraud flag', () => {
    expect(
      lockPrefill(FIELDS, { accountNumber: '100000000019', reason: 'fraud_flag', fraudFlag: 'f1' }),
    ).toEqual({ accountNumber: '100000000019', reason: 'fraud_flag', fraudFlag: 'f1' });
  });

  it('TC-LP-04 leaves a reason the published version does not offer, and what hangs on it', () => {
    const fields = FIELDS.map(field =>
      field.key === 'reason' ? { ...field, options: ['other'] } : field,
    );
    expect(lockPrefill(fields, { accountNumber: '1', reason: 'aml', graphAlert: '1' })).toEqual({
      accountNumber: '1',
    });
  });
});
