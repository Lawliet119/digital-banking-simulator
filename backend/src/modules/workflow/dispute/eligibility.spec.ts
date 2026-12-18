import type { TransferFacts } from '@modules/ledger';
import { disputeWindowDays, mayBeDisputed } from './eligibility';

const NOW = new Date('2026-12-18T12:00:00Z');
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
const transfer = (over: Partial<TransferFacts> = {}): TransferFacts => ({
  id: 't',
  type: 'TRANSFER',
  status: 'COMPLETED',
  amount: '1000',
  createdAt: daysAgo(1),
  toAccountId: 'a',
  senderUserId: 'me',
  recipientUserId: 'other',
  ...over,
});

describe('which transfer may be disputed', () => {
  it('TC-DS-05 the sender, a completed transfer, inside the window', () => {
    expect(mayBeDisputed(transfer(), 'me', 60, NOW)).toBe(true);
    expect(mayBeDisputed(transfer({ createdAt: daysAgo(60) }), 'me', 60, NOW)).toBe(true);
    expect(mayBeDisputed(transfer({ createdAt: daysAgo(60.1) }), 'me', 60, NOW)).toBe(false);
    expect(mayBeDisputed(transfer(), 'other', 60, NOW)).toBe(false);
    expect(mayBeDisputed(transfer({ type: 'DEPOSIT' }), 'me', 60, NOW)).toBe(false);
    expect(mayBeDisputed(transfer({ status: 'REJECTED' }), 'me', 60, NOW)).toBe(false);
  });

  it('TC-DS-06 the window is never shorter than the 60 days of the law', () => {
    expect(disputeWindowDays({})).toBe(60);
    expect(disputeWindowDays({ DISPUTE_WINDOW_DAYS: '30' })).toBe(60);
    expect(disputeWindowDays({ DISPUTE_WINDOW_DAYS: '90' })).toBe(90);
  });
});
