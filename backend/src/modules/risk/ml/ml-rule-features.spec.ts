import type { Features, TransferEvent } from '../features/feature-provider';
import { ML_RULE_FEATURE_NAMES, ML_V4_FEATURE_NAMES, mlV4FeatureVector } from './ml-features';
import { deriveRuleFeatures } from './ml-rule-features';

const event = (over: Partial<TransferEvent> = {}): TransferEvent => ({
  eventType: 'TransferCompleted',
  eventId: 'e',
  correlationId: 'c',
  transferId: 't',
  fromAccountId: 'a',
  toAccountId: 'b',
  fromUserId: 'u1',
  toUserId: 'u2',
  type: 'TRANSFER',
  amount: '10000000',
  fromBalanceBefore: '20000000',
  sameOwner: false,
  occurredAt: '2026-01-02T00:00:00.000Z',
  fromAccountCreatedAt: '2026-01-01T12:00:00.000Z',
  toAccountCreatedAt: '2025-01-01T00:00:00.000Z',
  ...over,
});

const facts = (over: Partial<Features> = {}): Features => ({
  txCount10m: 3,
  txCount1h: 4,
  historyCount30d: 10,
  medianAmount30dTimes2: '2000000',
  reverseTransferOccurredAt: '2026-01-01T23:58:00.000Z',
  newRecipients1h: 2,
  distinctRecipients24h: 5,
  sumOut24h: '0',
  smallTxCount24h: 0,
  reciprocalTransfers30d: 2,
  ...over,
});

describe('deriveRuleFeatures (ML M10)', () => {
  it('turns the six rule inputs into raw numbers, with no threshold and no 0/1', () => {
    expect(deriveRuleFeatures(event(), facts())).toEqual({
      tx_count_10m: 3,
      new_recipients_1h: 2,
      amount_to_median_30d: 10, // 10,000,000 / median 1,000,000
      account_age_hours: 12,
      amount_to_balance: 0.5,
      seconds_since_reverse: 120,
      reciprocal_transfers_30d: 2,
    });
  });

  it('gives NaN, not an invented number, when the history, reverse transfer or balance is missing', () => {
    const out = deriveRuleFeatures(
      event({ fromBalanceBefore: '0' }),
      facts({ medianAmount30dTimes2: null, reverseTransferOccurredAt: null }),
    );
    expect(out.amount_to_median_30d).toBeNaN();
    expect(out.seconds_since_reverse).toBeNaN();
    expect(out.amount_to_balance).toBeNaN();
  });

  it('treats an account snapshot created after the transfer as age 0 (as R3 did)', () => {
    const out = deriveRuleFeatures(
      event({ fromAccountCreatedAt: '2026-01-03T00:00:00.000Z' }),
      facts(),
    );
    expect(out.account_age_hours).toBe(0);
  });

  it('keeps an exact half-dong median: 2 x amount / (2 x median)', () => {
    const out = deriveRuleFeatures(event({ amount: '3' }), facts({ medianAmount30dTimes2: '3' }));
    expect(out.amount_to_median_30d).toBe(2);
  });

  it('builds the 27-column vector in ML_V4_FEATURE_NAMES order', () => {
    expect(ML_V4_FEATURE_NAMES).toHaveLength(27);
    const rule = deriveRuleFeatures(event(), facts());
    const historical = Object.fromEntries(
      ML_V4_FEATURE_NAMES.slice(0, 15).map((name, index) => [name, index]),
    ) as never;
    const vector = mlV4FeatureVector(historical, null, 24, rule);
    expect(vector).toHaveLength(27);
    expect(vector.slice(15, 20).every(Number.isNaN)).toBe(true);
    expect(vector[20]).toBe(24);
    expect(vector.slice(21)).toEqual(ML_RULE_FEATURE_NAMES.map(name => rule[name]));
  });
});
