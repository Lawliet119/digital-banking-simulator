import { Injectable } from '@nestjs/common';
import { performance } from 'node:perf_hooks';
import { RuleSetRepository } from '../config/rule-set.repository';
import type {
  DelayedMarkHours,
  DelayedMlScore,
  DelayedMlScorer,
  DelayedMlScoringInput,
} from '../graph/delayed-graph-scoring.service';
import { topFeatures } from './explain';
import {
  ML_V2_FEATURE_VERSION,
  ML_V3_FEATURE_VERSION,
  combineMlWithGraphFeatures,
  mlV2FeatureVector,
  mlV3FeatureVector,
} from './ml-features';
import { MlModelRegistry } from './ml-model-registry';
import { ruleColumnsFromSnapshot, scoreAtMark } from './one-score';

/**
 * The scorer of the marks after t = 0 (ML M7 and ML M9, plan §4.3).
 *
 * Under a rule set with a `model` block (version 6 on) it is the one `featureVersion: 3` model: at the
 * 24 h and the 168 h mark it takes the 15 historical features recorded at t = 0 and the 5 graph features
 * computed at that mark, adds `as_of_hours`, and answers with the threshold of THAT mark. Under the older
 * `delayedMl` block (versions 4 and 5) it is the `featureVersion: 2` model at the 24 h mark only. Whether
 * a result only watches (`live: false`) or may open a flag comes from the same block; the worker decides
 * what to write.
 */
@Injectable()
export class MlDelayedShadowScorer implements DelayedMlScorer {
  constructor(
    private readonly ruleSets: RuleSetRepository,
    private readonly models: MlModelRegistry,
  ) {}

  async activeMarks(): Promise<readonly DelayedMarkHours[]> {
    const ruleSet = await this.ruleSets.current();
    if (ruleSet.model) return [24, 168];
    return ruleSet.delayedMl ? [24] : [];
  }

  async isOneScore(): Promise<boolean> {
    return (await this.ruleSets.current()).oneScore === true;
  }

  async scoreDelayed(input: DelayedMlScoringInput): Promise<DelayedMlScore | null> {
    const ruleSet = await this.ruleSets.current();
    const markHours = input.markHours ?? 24;

    if (ruleSet.model) {
      const mark = ruleSet.model.marks.find(m => m.hours === markHours);
      if (!mark) return null;
      if (ruleSet.oneScore) {
        // ML M10: the one score. It needs the seven raw rule columns of t = 0; a decision without them (written
        // before the one score) is an error, never scored with invented numbers.
        const scored = scoreAtMark(
          this.models,
          ruleSet.model,
          input.historical,
          input.graph,
          markHours,
          ruleColumnsFromSnapshot(input.rule),
        );
        return {
          modelId: scored.modelId,
          probability: scored.probability,
          threshold: scored.threshold,
          wouldFlag: scored.score >= 50,
          topFeatures: scored.topFeatures,
          inferenceMs: scored.inferenceMs,
          live: mark.role === 'FLAG',
          markHours,
          flagSource: 'MODEL',
          score: scored.score,
        };
      }
      const model = this.models.get(ruleSet.model.modelId);
      if (!model) throw new Error(`ML model not loaded: ${ruleSet.model.modelId}`);
      if (model.meta.featureVersion !== ML_V3_FEATURE_VERSION) {
        throw new Error(
          `ML model ${ruleSet.model.modelId} has featureVersion ${model.meta.featureVersion}, expected ${ML_V3_FEATURE_VERSION}`,
        );
      }
      const vector = mlV3FeatureVector(input.historical, input.graph, markHours);
      const started = performance.now();
      const probability = model.probability(vector);
      const top = topFeatures(model, vector, 3);
      const inferenceMs = performance.now() - started;
      return {
        modelId: ruleSet.model.modelId,
        probability,
        threshold: mark.threshold,
        wouldFlag: probability >= mark.threshold,
        topFeatures: top,
        inferenceMs,
        live: mark.role === 'FLAG',
        markHours,
        flagSource: 'DELAYED_ML_V3',
      };
    }

    const config = ruleSet.delayedMl;
    // The v2 model of versions 4 and 5 knows the 24-hour mark only; a 168-hour result is not its to give.
    if (!config || markHours !== 24) return null;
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
      markHours: 24,
      flagSource: 'DELAYED_ML_V2',
    };
  }
}
