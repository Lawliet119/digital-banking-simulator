/**
 * The fifteen historical features of the ML layer (plan §4.1), defined ONCE.
 *
 * Both providers (the SQL one in the worker, the in-memory one that exports the training table)
 * only gather integer facts about the transfer and hand them to `deriveMlFeatures`. Everything
 * that is arithmetic (the logarithm, the ratios, the Vietnam time of day, the `-1` and `0` for a
 * missing previous transfer) happens here and nowhere else, so a feature cannot mean one thing in
 * training and another in the worker. The facts are exact integers (money as `bigint`), which is
 * also why the two providers agree to the last bit, not just to a tolerance.
 *
 * **Time is compared in milliseconds**, as everywhere in `risk/features`: a window "in the last
 * hour, this transfer included" is `(t - 1h, t]` on the millisecond-truncated `created_at`, and all
 * transfers of one millisecond are visible together. "The previous transfer" of an account is the
 * one that comes right before this one when its transfers are ordered by `(millisecond, transfer id)`.
 */

import type { GraphFeatures } from '../graph/graph-features';

/** Bumped when a feature changes meaning; the exported table and every model carry it. */
export const ML_FEATURE_VERSION = 1;
/** Feature version 2 (ML M7): the 15 historical columns followed by the 5 graph columns at t + 24h. */
export const ML_V2_FEATURE_VERSION = 2;

/** The model's input columns, in the order of the training table and of the model's feature vector. */
export const ML_FEATURE_NAMES = [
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
] as const;

export type MlFeatureName = (typeof ML_FEATURE_NAMES)[number];

/** The five graph features appended in ML M7 (plan §4.2, neo4j plan §5), in exact order. */
export const ML_GRAPH_FEATURE_NAMES = [
  'cycle_length',
  'parallel_mule_count',
  'dwell_time_min',
  'forwarded_amount_match',
  'receiver_onward_reach_7d',
] as const;

export type MlGraphFeatureName = (typeof ML_GRAPH_FEATURE_NAMES)[number];

/** All twenty features for the delayed 24-hour model (ML M7). */
export const ML_V2_FEATURE_NAMES = [...ML_FEATURE_NAMES, ...ML_GRAPH_FEATURE_NAMES] as const;

export type MlV2FeatureName = (typeof ML_V2_FEATURE_NAMES)[number];

/** Feature version 3 (ML M9): one model for t=0, 24 h and 168 h, so v2 plus the hours since the transfer. */
export const ML_V3_FEATURE_VERSION = 3;

/** The 21 features of the three-mark model: the 20 of v2 and `as_of_hours` (0, 24 or 168). */
export const ML_V3_FEATURE_NAMES = [...ML_V2_FEATURE_NAMES, 'as_of_hours'] as const;

export type MlV3FeatureName = (typeof ML_V3_FEATURE_NAMES)[number];

/** Feature version 5 (ML M10 lap 5): version 4 and `reciprocal_transfers_30d`. */
export const ML_V5_FEATURE_VERSION = 5;

/** Feature version 4 (ML M10): one score, so the six hard rules become six raw columns of the model. */
export const ML_V4_FEATURE_VERSION = 4;

/**
 * The six raw numbers the rules R1–R6 used to read (no threshold, no 0/1). Defined once, in
 * `deriveRuleFeatures` (`ml-rule-features.ts`); the training table and the worker both call it.
 * R1 `tx_count_10m`, R2 `amount_to_median_30d`, R3 `account_age_hours`, R4 `seconds_since_reverse`,
 * R5 `new_recipients_1h`, R6 `amount_to_balance`.
 */
export const ML_RULE_FEATURE_NAMES = [
  'tx_count_10m',
  'new_recipients_1h',
  'amount_to_median_30d',
  'account_age_hours',
  'amount_to_balance',
  'seconds_since_reverse',
] as const;

export type MlRuleFeatureName = (typeof ML_RULE_FEATURE_NAMES)[number];

/** The 27 features of the one-score model: v3 and the six raw rule columns. */
export const ML_V4_FEATURE_NAMES = [...ML_V3_FEATURE_NAMES, ...ML_RULE_FEATURE_NAMES] as const;

export type MlV4FeatureName = (typeof ML_V4_FEATURE_NAMES)[number];

/**
 * Lap 5: how many times the recipient sent money back to the sender in the 30 days before the transfer.
 * A raw integer, no threshold. Defined once, in `deriveRuleFeatures`.
 */
export const ML_V5_EXTRA_FEATURE_NAMES = ['reciprocal_transfers_30d'] as const;

/** The 28 features of lap 5: v4 and the reciprocal-transfer count. */
export const ML_V5_FEATURE_NAMES = [...ML_V4_FEATURE_NAMES, ...ML_V5_EXTRA_FEATURE_NAMES] as const;

export type MlV5FeatureName = (typeof ML_V5_FEATURE_NAMES)[number];

/** Supported model feature versions -> exact ordered column lists. */
export const ML_FEATURE_SETS: Readonly<Record<1 | 2 | 3 | 4 | 5, readonly string[]>> = {
  1: ML_FEATURE_NAMES,
  2: ML_V2_FEATURE_NAMES,
  3: ML_V3_FEATURE_NAMES,
  4: ML_V4_FEATURE_NAMES,
  5: ML_V5_FEATURE_NAMES,
};

/** One number per column. Money is a `number`: the model needs its magnitude, and sums stay far below 2^53. */
export type MlFeatures = Readonly<Record<MlFeatureName, number>>;

/** One number per column for the 20-feature v2 model (15 historical + 5 graph). */
export type MlV2Features = Readonly<Record<MlV2FeatureName, number>>;

/**
 * Personal data the model must never see (plan §1). A feature name that contains one of these, in
 * any letter case, is refused by a unit test, so a later feature cannot add it by accident.
 */
export const FORBIDDEN_FEATURE_NAMES = [
  'gender',
  'dateOfBirth',
  'permanentAddress',
  'idNumber',
  'phoneNumber',
  'fullName',
] as const;

/** Fragments of those names that must not appear inside a feature name either. */
export const FORBIDDEN_FEATURE_FRAGMENTS = ['gender', 'birth', 'address', 'phone'] as const;

/** What a provider learned about one transfer; `deriveMlFeatures` turns it into the fifteen columns. */
export interface MlRawFacts {
  /** `occurredAt` of the transfer, epoch milliseconds. */
  readonly occMs: number;
  /** `a`: the amount of this transfer, whole dong. */
  readonly amount: bigint;
  /** Transfers of the sender in `(t - 1 min, t]`, this one included. */
  readonly count1m: number;
  /** Transfers of the sender in `(t - 1 h, t]`, this one included. */
  readonly count1h: number;
  /** Their total amount, this transfer included. */
  readonly sum1h: bigint;
  /** The sender's previous transfer (see the file comment); `null` if this is the first. */
  readonly previous: { readonly atMs: number; readonly amount: bigint } | null;
  /** Different recipients of the sender in 1 h, this transfer's recipient included. */
  readonly uniqueRecipients1h: number;
  /** The same over 24 h. */
  readonly uniqueRecipients24h: number;
  /** Different senders into the recipient in 24 h, this transfer's sender included. */
  readonly uniqueSenders24h: number;
  /** True when the sender had no completed transfer to this recipient strictly before `t`. */
  readonly firstTime: boolean;
  /** Money that arrived at the sender in the 24 h before `t` (this transfer is not part of it). */
  readonly inflow24h: bigint;
  /** Money the sender sent in `(t - 24 h, t]`, this transfer included. */
  readonly outflow24h: bigint;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Vietnam is UTC+7 all year, with no daylight saving. */
const VIETNAM_OFFSET_MS = 7 * HOUR_MS;

/**
 * Hour-of-day risk in Vietnam time: 2 for 00:00–04:59, 1 for 22:00–23:59 and 05:00–05:59, else 0.
 * The remainder is made non-negative so a time before 1970 still lands in 0–23.
 */
export function timeOfDayRisk(occMs: number): 0 | 1 | 2 {
  const msOfDay = (((occMs + VIETNAM_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
  const hour = Math.floor(msOfDay / HOUR_MS);
  if (hour <= 4) return 2;
  if (hour >= 22 || hour === 5) return 1;
  return 0;
}

function requireFact(ok: boolean, what: string): void {
  if (!ok) throw new Error(`Invalid ML facts: ${what}`);
}

export function deriveMlFeatures(raw: MlRawFacts): MlFeatures {
  // These cannot be false for a real transfer; a provider that breaks them has a bug, and a quiet
  // wrong feature would reach the model, so it fails here instead.
  requireFact(raw.amount > 0n, 'amount must be positive');
  requireFact(raw.count1m >= 1 && raw.count1h >= raw.count1m, 'counts include this transfer');
  requireFact(raw.sum1h >= raw.amount, 'one-hour total includes this transfer');
  requireFact(raw.outflow24h >= raw.sum1h, '24-hour outflow includes the one-hour total');
  requireFact(
    raw.uniqueRecipients1h >= 1 && raw.uniqueRecipients24h >= raw.uniqueRecipients1h,
    'recipient counts include this transfer',
  );
  requireFact(raw.uniqueSenders24h >= 1, 'sender count includes this transfer');
  requireFact(raw.inflow24h >= 0n, 'inflow cannot be negative');
  requireFact(raw.previous === null || raw.previous.amount > 0n, 'previous amount is positive');
  requireFact(raw.previous === null || raw.previous.atMs <= raw.occMs, 'previous is not later');

  const amount = Number(raw.amount);
  const previous = raw.previous;
  const diff = previous === null ? 0n : raw.amount - previous.amount;
  return {
    amount_received: amount,
    amount_log: Math.log(amount),
    time_of_day_risk: timeOfDayRisk(raw.occMs),
    time_delta_seconds: previous === null ? -1 : Math.floor((raw.occMs - previous.atMs) / 1000),
    velocity_count_1m: raw.count1m,
    velocity_count_1h: raw.count1h,
    velocity_sum_amount_1h: Number(raw.sum1h),
    velocity_spike_ratio: amount / Number(raw.sum1h),
    amount_diff: Number(diff),
    amount_diff_ratio: previous === null ? 0 : Number(diff) / Number(previous.amount),
    unique_recipients_1h: raw.uniqueRecipients1h,
    unique_recipients_24h: raw.uniqueRecipients24h,
    unique_senders_to_account_24h: raw.uniqueSenders24h,
    is_first_time_interaction: raw.firstTime ? 1 : 0,
    // The divisor is never zero: this transfer is in the outflow, and `+ 1` guards the rest.
    in_out_ratio: Number(raw.inflow24h) / (Number(raw.outflow24h) + 1),
  };
}

/** The feature vector in `ML_FEATURE_NAMES` order, as a v1 model reads it. */
export function mlFeatureVector(features: MlFeatures): number[] {
  return ML_FEATURE_NAMES.map(name => features[name]);
}

/** Joins the 15 historical features with the 5 graph features (plan §4.2 / M7). */
export function combineMlWithGraphFeatures(
  historical: MlFeatures,
  graph: GraphFeatures,
): MlV2Features {
  return {
    ...historical,
    cycle_length: graph.cycleLength,
    parallel_mule_count: graph.parallelMuleCount,
    dwell_time_min: graph.dwellTimeMin,
    forwarded_amount_match: graph.forwardedAmountMatch,
    receiver_onward_reach_7d: graph.receiverOnwardReach7d,
  };
}

/** The 20-element feature vector in `ML_V2_FEATURE_NAMES` order, as a v2 model reads it. */
export function mlV2FeatureVector(features: MlV2Features): number[] {
  return ML_V2_FEATURE_NAMES.map(name => features[name]);
}

/**
 * The 21-element vector of the three-mark model (`featureVersion: 3`) in `ML_V3_FEATURE_NAMES` order.
 * `graph` is `null` at t = 0: the graph is not asked yet, so its five columns are NaN (the model was
 * trained with that and sends them down the branch it learned). `asOfHours` is the NOMINAL mark (0, 24
 * or 168), also when a demo compresses the clock.
 */
export function mlV3FeatureVector(
  historical: MlFeatures,
  graph: GraphFeatures | null,
  asOfHours: number,
): number[] {
  const graphColumns = graph
    ? [
        graph.cycleLength,
        graph.parallelMuleCount,
        graph.dwellTimeMin,
        graph.forwardedAmountMatch,
        graph.receiverOnwardReach7d,
      ]
    : ML_GRAPH_FEATURE_NAMES.map(() => Number.NaN);
  return [...ML_FEATURE_NAMES.map(name => historical[name]), ...graphColumns, asOfHours];
}

/**
 * The 27-element vector of the one-score model (`featureVersion: 4`) in `ML_V4_FEATURE_NAMES` order:
 * the 21 of `mlV3FeatureVector`, then the six rule columns (taken at t = 0 and reused at every mark).
 */
export function mlV4FeatureVector(
  historical: MlFeatures,
  graph: GraphFeatures | null,
  asOfHours: number,
  rule: MlRuleFeatures,
): number[] {
  return [
    ...mlV3FeatureVector(historical, graph, asOfHours),
    ...ML_RULE_FEATURE_NAMES.map(name => rule[name]),
  ];
}

/**
 * The 28-element vector of lap 5 (`featureVersion: 5`) in `ML_V5_FEATURE_NAMES` order: the 27 of
 * `mlV4FeatureVector`, then `reciprocal_transfers_30d` (taken at t = 0 and reused at every mark).
 */
export function mlV5FeatureVector(
  historical: MlFeatures,
  graph: GraphFeatures | null,
  asOfHours: number,
  rule: MlRuleFeatures,
): number[] {
  return [
    ...mlV4FeatureVector(historical, graph, asOfHours, rule),
    ...ML_V5_EXTRA_FEATURE_NAMES.map(name => rule[name]),
  ];
}

/** One number per rule column; `NaN` means "not available" (the model learned a branch for it). */
export type MlRuleFeatures = Readonly<
  Record<MlRuleFeatureName | 'reciprocal_transfers_30d', number>
>;
