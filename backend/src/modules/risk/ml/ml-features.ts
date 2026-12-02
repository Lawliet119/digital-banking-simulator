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

/** Bumped when a feature changes meaning; the exported table and every model carry it. */
export const ML_FEATURE_VERSION = 1;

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

/** One number per column. Money is a `number`: the model needs its magnitude, and sums stay far below 2^53. */
export type MlFeatures = Readonly<Record<MlFeatureName, number>>;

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

/** The feature vector in `ML_FEATURE_NAMES` order, as the model reads it. */
export function mlFeatureVector(features: MlFeatures): number[] {
  return ML_FEATURE_NAMES.map(name => features[name]);
}
