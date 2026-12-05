import type { Features, TransferEvent } from './features/feature-provider';
import { toFeatureSnapshot, type FeatureInput } from './features/feature-snapshot';
import type { MlFeatures } from './ml/ml-features';
import type { RuleSnapshot } from './ml/one-score';

/** What `risk_decisions.feature_snapshot` holds under a one-score rule set (ML M10). */
export type OneScoreSnapshot = FeatureInput & { ml: MlFeatures; rule: RuleSnapshot };

/**
 * The facts of the decision plus the fifteen ML features under `ml` (as before) and the seven raw rule columns
 * under `rule`. The 24 h and 168 h marks read both back, so a later mark scores with what t = 0 saw and not with
 * numbers recomputed later.
 */
export function toFeatureSnapshotWithMl(
  event: TransferEvent,
  features: Features,
  ml: MlFeatures,
  rule: RuleSnapshot,
): OneScoreSnapshot {
  return { ...toFeatureSnapshot(event, features), ml, rule };
}
