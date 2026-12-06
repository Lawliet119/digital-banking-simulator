import { Injectable } from '@nestjs/common';
import { RuleSetRepository } from '../config/rule-set.repository';
import type {
  DelayedMarkHours,
  DelayedMlScore,
  DelayedMlScorer,
  DelayedMlScoringInput,
} from '../graph/delayed-graph-scoring.service';
import { MlModelRegistry } from './ml-model-registry';
import { ruleColumnsFromSnapshot, scoreAtMark } from './one-score';

/**
 * The scorer of the marks after t = 0 (ML M7, ML M9, one score since ML M10): at 24 h and 168 h it takes the 15
 * historical features and the seven raw rule columns recorded at t = 0 and the 5 graph features computed at that mark,
 * and answers with the same 0-100 score as the worker at t = 0 (`scoreAtMark`). The result may open a flag; the
 * delayed job decides what to write.
 */
@Injectable()
export class MlDelayedShadowScorer implements DelayedMlScorer {
  constructor(
    private readonly ruleSets: RuleSetRepository,
    private readonly models: MlModelRegistry,
  ) {}

  activeMarks(): Promise<readonly DelayedMarkHours[]> {
    return Promise.resolve([24, 168]);
  }

  async scoreDelayed(input: DelayedMlScoringInput): Promise<DelayedMlScore | null> {
    const { model } = await this.ruleSets.current();
    const markHours = input.markHours ?? 24;
    const mark = model.marks.find(m => m.hours === markHours);
    if (!mark) return null;
    // A decision without the seven raw columns is an error, never scored with invented numbers.
    const scored = scoreAtMark(
      this.models,
      model,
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
      live: true,
      markHours,
      flagSource: 'MODEL',
      score: scored.score,
    };
  }
}
