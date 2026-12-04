import { Injectable } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { RuleSetRepository } from '../config/rule-set.repository';
import type {
  DelayedMlScore,
  DelayedMlScorer,
  DelayedMlScoringInput,
} from '../graph/delayed-graph-scoring.service';
import { topFeatures } from './explain';
import {
  ML_V2_FEATURE_VERSION,
  combineMlWithGraphFeatures,
  mlV2FeatureVector,
} from './ml-features';
import { MlModelRegistry } from './ml-model-registry';

/**
 * 20-feature delayed 24-hour shadow ML scorer (ML M7, plan §4.3).
 *
 * Reads the current rule set's optional `delayedMl` block, validates that the configured model is a
 * `featureVersion: 2` (20-feature) LightGBM dump in `MlModelRegistry`, combines the 15 historical
 * features recorded at t = 0 with the 5 Neo4j graph features computed at t + 24h, and returns the
 * score + top 3 Vietnamese explanations. Whether the result only watches (`live: false`, version 4) or
 * may open a flag (`live: true`, version 5) comes from the same block; the worker decides what to write.
 */
@Injectable()
export class MlDelayedShadowScorer implements DelayedMlScorer {
  constructor(
    private readonly ruleSets: RuleSetRepository,
    private readonly models: MlModelRegistry,
  ) {}

  async scoreDelayed(input: DelayedMlScoringInput): Promise<DelayedMlScore | null> {
    const ruleSet = await this.ruleSets.current();
    const config = ruleSet.delayedMl;
    if (!config) return null;

    const model = this.models.get(config.modelId);
    if (!model) {
      throw new Error(`Delayed ML model not loaded: ${config.modelId}`);
    }
    if (model.meta.featureVersion !== ML_V2_FEATURE_VERSION) {
      throw new Error(
        `Delayed ML model ${config.modelId} has featureVersion ${model.meta.featureVersion}, expected ${ML_V2_FEATURE_VERSION}`,
      );
    }

    const combined = combineMlWithGraphFeatures(input.historical, input.graph);
    const vector = mlV2FeatureVector(combined);

    const started = performance.now();
    const probability = model.probability(vector);
    const top = topFeatures(model, vector, 3);
    const inferenceMs = performance.now() - started;

    return {
      modelId: config.modelId,
      probability,
      threshold: config.threshold,
      wouldFlag: probability >= config.threshold,
      topFeatures: top,
      inferenceMs,
      live: config.live,
    };
  }
}
