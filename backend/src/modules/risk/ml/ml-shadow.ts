import { performance } from 'node:perf_hooks';
import type { MlShadowConfig } from '../config/rule-set';
import type { TransferEvent } from '../features/feature-provider';
import { topFeatures, type TopFeature } from './explain';
import type { MlModelRegistry } from './ml-model-registry';
import {
  ML_FEATURE_NAMES,
  ML_FEATURE_VERSION,
  ML_V3_FEATURE_VERSION,
  mlV3FeatureVector,
  type MlFeatures,
} from './ml-features';

/** Why a transfer got no model result. A fixed set, so it can be a metric label. */
export type MlShadowFailure = 'model_missing' | 'failed';

export class MlShadowError extends Error {
  constructor(
    readonly failure: MlShadowFailure,
    options?: { cause?: unknown },
  ) {
    super(`ML shadow scoring: ${failure}`, options);
    this.name = 'MlShadowError';
  }
}

/** What the model said about one transfer, recorded next to the decision and never acted on. */
export interface MlShadowResult {
  readonly modelId: string;
  readonly probability: number;
  /** The probability at which the model would have flagged (from the rule set). */
  readonly threshold: number;
  readonly wouldFlag: boolean;
  /** The (at most three) features that moved the score most. */
  readonly topFeatures: readonly TopFeature[];
  /** The fifteen features the model saw. */
  readonly features: MlFeatures;
  /** Time spent in the model itself (walk the trees and explain), not in reading the features. */
  readonly inferenceMs: number;
}

export interface MlShadowDeps {
  readonly models: Pick<MlModelRegistry, 'get'>;
  readonly extractMl: (event: TransferEvent) => Promise<MlFeatures>;
  /** Milliseconds, monotonic; replaceable so a test controls the clock. */
  readonly now?: () => number;
}

/**
 * Scores `event` with the model the rule set names. Throws `MlShadowError`; the caller decides what a
 * failure means (in shadow mode: nothing is recorded and the rules go on, so a model fault can never
 * hold back a flag).
 */
export async function scoreMlShadow(
  deps: MlShadowDeps,
  event: TransferEvent,
  config: MlShadowConfig,
): Promise<MlShadowResult> {
  const model = deps.models.get(config.modelId);
  if (!model) throw new MlShadowError('model_missing');
  // v1 reads the fifteen columns; v3 (ML M9) reads 21, with the graph columns NaN at t = 0 and as_of_hours 0.
  const featureVersion = model.meta.featureVersion;
  if (featureVersion !== ML_FEATURE_VERSION && featureVersion !== ML_V3_FEATURE_VERSION) {
    throw new MlShadowError('failed');
  }
  const now = deps.now ?? (() => performance.now());
  try {
    const features = await deps.extractMl(event);
    const started = now();
    const vector =
      featureVersion === ML_V3_FEATURE_VERSION
        ? mlV3FeatureVector(features, null, 0)
        : ML_FEATURE_NAMES.map(name => features[name]);
    const probability = model.probability(vector);
    const top = topFeatures(model, vector);
    const inferenceMs = now() - started;
    return {
      modelId: config.modelId,
      probability,
      threshold: config.threshold,
      wouldFlag: probability >= config.threshold,
      topFeatures: top,
      features,
      inferenceMs,
    };
  } catch (cause) {
    throw new MlShadowError('failed', { cause });
  }
}
