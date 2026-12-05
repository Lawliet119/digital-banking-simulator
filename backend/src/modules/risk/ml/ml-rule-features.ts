/**
 * The six raw rule columns of the one-score model (ML M10, `featureVersion: 4`), defined ONCE.
 *
 * They are the numbers R1–R6 compared with a threshold, without the threshold: the training table
 * (`export-ml-graph-features.ts`) and the worker call this same function, so a column cannot mean one
 * thing in training and another online. Only facts known at t = 0 go in (the rules never looked later),
 * so the value taken at t = 0 is reused at the 24 h and 168 h marks.
 *
 * Missing information is `NaN`, not a made-up number: the tree walker sends NaN down the branch the
 * model learned for `missing_type` (ADR-20 §5).
 */
import type { Features, TransferEvent } from '../features/feature-provider';
import { riskTimeNanoseconds } from '../risk-time';
import type { MlRuleFeatures } from './ml-features';

const HOUR_NS = 3_600_000_000_000n;
const SECOND_NS = 1_000_000_000n;

export function deriveRuleFeatures(event: TransferEvent, features: Features): MlRuleFeatures {
  const amount = BigInt(event.amount);
  const balance = BigInt(event.fromBalanceBefore);
  const occurredNs = riskTimeNanoseconds(event.occurredAt);

  // R3: a snapshot created after the transfer (a clock stepped back) is age 0, never negative.
  const ageNs = occurredNs - riskTimeNanoseconds(event.fromAccountCreatedAt);
  const accountAgeHours = ageNs <= 0n ? 0 : Number(ageNs) / Number(HOUR_NS);

  // R4: seconds since the latest reverse transfer in the prior hour; NaN when there is none.
  let secondsSinceReverse = Number.NaN;
  if (features.reverseTransferOccurredAt !== null) {
    const elapsed = occurredNs - riskTimeNanoseconds(features.reverseTransferOccurredAt);
    secondsSinceReverse = elapsed <= 0n ? 0 : Number(elapsed) / Number(SECOND_NS);
  }

  // R2: amount over the 30-day median; the median arrives doubled so an even history stays exact.
  const medianTimes2 =
    features.medianAmount30dTimes2 === null ? 0n : BigInt(features.medianAmount30dTimes2);

  return {
    tx_count_10m: features.txCount10m,
    new_recipients_1h: features.newRecipients1h,
    amount_to_median_30d:
      medianTimes2 > 0n ? (2 * Number(amount)) / Number(medianTimes2) : Number.NaN,
    account_age_hours: accountAgeHours,
    amount_to_balance: balance > 0n ? Number(amount) / Number(balance) : Number.NaN,
    seconds_since_reverse: secondsSinceReverse,
    // Lap 5: the transfers the recipient already sent back in the 30 days before this one.
    reciprocal_transfers_30d: features.reciprocalTransfers30d,
  };
}
