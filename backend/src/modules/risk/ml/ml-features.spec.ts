import { NOT_IN_GRAPH } from '../graph/graph-features';
import {
  FORBIDDEN_FEATURE_FRAGMENTS,
  FORBIDDEN_FEATURE_NAMES,
  ML_FEATURE_NAMES,
  ML_FEATURE_VERSION,
  ML_GRAPH_FEATURE_NAMES,
  ML_V2_FEATURE_NAMES,
  ML_V2_FEATURE_VERSION,
  combineMlWithGraphFeatures,
  deriveMlFeatures,
  mlFeatureVector,
  mlV2FeatureVector,
  timeOfDayRisk,
  type MlRawFacts,
} from './ml-features';

/** Vietnam is UTC+7: 17:00:00Z is 00:00 the next day there. */
const vietnam = (hhmmss: string, extraMs = 0): number =>
  Date.parse(`2026-03-10T${hhmmss}Z`) - 7 * 3_600_000 + extraMs;

const RAW: MlRawFacts = {
  occMs: Date.parse('2026-03-10T09:00:00.000Z'),
  amount: 1_000_000n,
  count1m: 1,
  count1h: 1,
  sum1h: 1_000_000n,
  previous: null,
  uniqueRecipients1h: 1,
  uniqueRecipients24h: 1,
  uniqueSenders24h: 1,
  firstTime: true,
  inflow24h: 0n,
  outflow24h: 1_000_000n,
};

describe('ML features: the definition of the table (plan §4.1)', () => {
  it('TC-ML2-01 has the fifteen columns of the plan, in its order, with a version', () => {
    expect(ML_FEATURE_NAMES).toEqual([
      'amount_received',
      'amount_log',
      'time_of_day_risk',
      'time_delta_seconds',
      'velocity_count_1m',
      'velocity_count_1h',
      'velocity_sum_amount_1h',
      'velocity_spike_ratio',
      'amount_diff',
      'amount_diff_ratio',
      'unique_recipients_1h',
      'unique_recipients_24h',
      'unique_senders_to_account_24h',
      'is_first_time_interaction',
      'in_out_ratio',
    ]);
    expect(new Set(ML_FEATURE_NAMES).size).toBe(15);
    expect(ML_FEATURE_VERSION).toBe(1);
  });

  it('TC-ML2-02 no feature name carries personal data', () => {
    for (const name of ML_V2_FEATURE_NAMES) {
      for (const forbidden of FORBIDDEN_FEATURE_NAMES) {
        expect(name.toLowerCase()).not.toBe(forbidden.toLowerCase());
      }
      for (const fragment of FORBIDDEN_FEATURE_FRAGMENTS) {
        expect(name.toLowerCase()).not.toContain(fragment);
      }
    }
    expect([...FORBIDDEN_FEATURE_NAMES]).toEqual([
      'gender',
      'dateOfBirth',
      'permanentAddress',
      'idNumber',
      'phoneNumber',
      'fullName',
    ]);
  });

  it('TC-M7-01 v2 feature contract appends the 5 graph columns in exact plan order', () => {
    expect(ML_V2_FEATURE_VERSION).toBe(2);
    expect(ML_GRAPH_FEATURE_NAMES).toEqual([
      'cycle_length',
      'parallel_mule_count',
      'dwell_time_min',
      'forwarded_amount_match',
      'receiver_onward_reach_7d',
    ]);
    expect(ML_V2_FEATURE_NAMES).toHaveLength(20);
    expect(new Set(ML_V2_FEATURE_NAMES).size).toBe(20);
    expect(ML_V2_FEATURE_NAMES.slice(0, 15)).toEqual(ML_FEATURE_NAMES);
    expect(ML_V2_FEATURE_NAMES.slice(15)).toEqual(ML_GRAPH_FEATURE_NAMES);

    const hist = deriveMlFeatures(RAW);
    const v2 = combineMlWithGraphFeatures(hist, {
      inGraph: true,
      cycleLength: 3,
      parallelMuleCount: 5,
      dwellTimeMin: 120,
      forwardedAmountMatch: 1,
      receiverOnwardReach7d: 4,
    });
    const vec = mlV2FeatureVector(v2);
    expect(vec).toHaveLength(20);
    expect(vec.slice(15)).toEqual([3, 5, 120, 1, 4]);

    const missingVec = mlV2FeatureVector(combineMlWithGraphFeatures(hist, NOT_IN_GRAPH));
    expect(missingVec.slice(15)).toEqual([0, 0, -1, 0, 0]);
  });
});

describe('ML features: time of day in Vietnam time', () => {
  // The edges of every band, on both sides, to the millisecond.
  it.each([
    ['21:59:59', 999, 0],
    ['22:00:00', 0, 1],
    ['23:59:59', 999, 1],
    ['00:00:00', 0, 2],
    ['04:59:59', 999, 2],
    ['05:00:00', 0, 1],
    ['05:59:59', 999, 1],
    ['06:00:00', 0, 0],
    ['12:00:00', 0, 0],
  ])('TC-ML2-03 %s.%i in Vietnam is risk %i', (clock, ms, expected) => {
    expect(timeOfDayRisk(vietnam(clock, ms))).toBe(expected);
  });

  it('TC-ML2-03b is by Vietnam time, not by UTC: 17:00Z is already midnight there', () => {
    expect(timeOfDayRisk(Date.parse('2026-03-10T17:00:00.000Z'))).toBe(2);
    expect(timeOfDayRisk(Date.parse('2026-03-10T16:59:59.999Z'))).toBe(1); // 23:59:59.999 in Vietnam
    expect(timeOfDayRisk(Date.parse('2026-03-10T00:00:00.000Z'))).toBe(0); // 07:00 in Vietnam
  });

  it('TC-ML2-03c still lands in a band for an instant before 1970', () => {
    expect(timeOfDayRisk(-1)).toBe(0); // 06:59:59.999 on 1970-01-01 in Vietnam
    expect(timeOfDayRisk(-7 * 3_600_000 - 1)).toBe(1); // 23:59:59.999 on 1969-12-31
  });
});

describe('ML features: deriving the columns from the facts', () => {
  it('TC-ML2-04 the first transfer of an account has the "no previous" values', () => {
    const f = deriveMlFeatures(RAW);
    expect(f.time_delta_seconds).toBe(-1);
    expect(f.amount_diff).toBe(0);
    expect(f.amount_diff_ratio).toBe(0);
    expect(f.amount_received).toBe(1_000_000);
    expect(f.amount_log).toBe(Math.log(1_000_000));
    expect(f.velocity_spike_ratio).toBe(1);
    expect(f.is_first_time_interaction).toBe(1);
    expect(f.in_out_ratio).toBe(0);
  });

  it('TC-ML2-05 the previous transfer gives the delta in whole seconds (rounded down), the difference and its ratio', () => {
    const f = deriveMlFeatures({
      ...RAW,
      amount: 750_000n,
      sum1h: 1_750_000n,
      outflow24h: 1_750_000n,
      count1h: 2,
      previous: { atMs: RAW.occMs - 90_999, amount: 1_000_000n },
    });
    expect(f.time_delta_seconds).toBe(90); // 90.999 s
    expect(f.amount_diff).toBe(-250_000);
    expect(f.amount_diff_ratio).toBe(-0.25);
    expect(f.velocity_spike_ratio).toBeCloseTo(750_000 / 1_750_000, 15);
  });

  it('TC-ML2-05b a previous transfer in the very same millisecond is 0 seconds before', () => {
    const f = deriveMlFeatures({
      ...RAW,
      count1h: 2,
      sum1h: 2_000_000n,
      outflow24h: 2_000_000n,
      previous: { atMs: RAW.occMs, amount: 1_000_000n },
    });
    expect(f.time_delta_seconds).toBe(0);
  });

  it('TC-ML2-06 in_out_ratio is money in over money out plus one, and 0 when nothing came in', () => {
    const f = deriveMlFeatures({ ...RAW, inflow24h: 5_000_000n });
    expect(f.in_out_ratio).toBe(5_000_000 / 1_000_001);
    expect(deriveMlFeatures(RAW).in_out_ratio).toBe(0);
    // The divisor is at least 2 whenever this transfer is part of the outflow, so it is never zero.
    expect(
      Number.isFinite(
        deriveMlFeatures({ ...RAW, amount: 1n, sum1h: 1n, outflow24h: 1n }).in_out_ratio,
      ),
    ).toBe(true);
  });

  it('TC-ML2-07 the vector follows ML_FEATURE_NAMES', () => {
    const f = deriveMlFeatures(RAW);
    expect(mlFeatureVector(f)).toEqual(ML_FEATURE_NAMES.map(name => f[name]));
    expect(mlFeatureVector(f)).toHaveLength(15);
  });

  it.each<[string, Partial<MlRawFacts>]>([
    ['a zero amount', { amount: 0n }],
    ['a count that does not include this transfer', { count1m: 0 }],
    ['one minute counting more than one hour', { count1m: 3, count1h: 2 }],
    ['an hourly total below this amount', { sum1h: 999_999n }],
    ['a daily outflow below the hourly total', { outflow24h: 999_999n }],
    ['no recipient', { uniqueRecipients1h: 0 }],
    ['fewer recipients in 24 h than in 1 h', { uniqueRecipients1h: 2, uniqueRecipients24h: 1 }],
    ['no sender', { uniqueSenders24h: 0 }],
    ['a negative inflow', { inflow24h: -1n }],
    ['a previous transfer of zero money', { previous: { atMs: 0, amount: 0n } }],
    [
      'a previous transfer in the future',
      { previous: { atMs: RAW.occMs + 1, amount: 1_000_000n } },
    ],
  ])('TC-ML2-08 refuses facts that cannot be true: %s', (_name, change) => {
    expect(() => deriveMlFeatures({ ...RAW, ...change })).toThrow(/Invalid ML facts/);
  });
});
