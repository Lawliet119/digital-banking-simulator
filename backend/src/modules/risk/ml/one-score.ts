import { performance } from 'node:perf_hooks';
import type { MarkModelConfig } from '../config/rule-set';
import type { GraphFeatures } from '../graph/graph-features';
import { topFeatures, type TopFeature } from './explain';
import {
  ML_RULE_FEATURE_NAMES,
  ML_V5_EXTRA_FEATURE_NAMES,
  ML_V5_FEATURE_VERSION,
  mlV5FeatureVector,
  type MlFeatures,
  type MlRuleFeatures,
} from './ml-features';
import type { MlModelRegistry } from './ml-model-registry';
import { levelOfScore, toScore, type ScoreLevel } from './model-score';
import type { TreeModel } from './tree-model';

/**
 * The one score at ANY mark (ML M10): the model of the rule set reads the 28 columns and answers with a
 * probability, a score from 0 to 100, a level and its three strongest columns. The worker at t = 0 and the
 * delayed job at 24 h and 168 h both call `scoreAtMark`, so a mark cannot score differently from another.
 */

/** Why a transfer got no score. A fixed set, so it can be a metric label. */
export type OneScoreFailure = 'model_missing' | 'failed';

export class OneScoreError extends Error {
  constructor(
    readonly failure: OneScoreFailure,
    options?: { cause?: unknown },
  ) {
    super(`One-score model: ${failure}`, options);
    this.name = 'OneScoreError';
  }
}

export interface OneScoreResult {
  readonly modelId: string;
  readonly probability: number;
  /** The probability at which the score is 50: the one open threshold of the rule set. */
  readonly threshold: number;
  /** The integer score, 0 to 100; a flag opens at 50 or more. */
  readonly score: number;
  readonly level: ScoreLevel;
  readonly topFeatures: readonly TopFeature[];
  readonly inferenceMs: number;
}

/**
 * The model of a one-score rule set, checked against it. The thresholds that pin the score map are in the rule
 * set AND in the model file; if they differ, whoever deployed one of them made a mistake, and scoring with either
 * would show a score nobody measured, so it throws instead.
 */
export function oneScoreModel(
  models: Pick<MlModelRegistry, 'get'>,
  config: MarkModelConfig,
): TreeModel {
  const model = models.get(config.modelId);
  if (!model) throw new OneScoreError('model_missing');
  if (model.meta.featureVersion !== ML_V5_FEATURE_VERSION) throw new OneScoreError('failed');
  const open = config.marks[0].threshold;
  if (
    model.meta.threshold !== open ||
    model.meta.highThreshold !== config.highThreshold ||
    config.marks.some((mark, index) => mark.threshold !== model.meta.marks?.[index]?.threshold)
  ) {
    throw new OneScoreError('failed');
  }
  return model;
}

/** Scores one vector. `hours` is the NOMINAL mark (0, 24 or 168), whatever the demo clock does. */
export function scoreAtMark(
  models: Pick<MlModelRegistry, 'get'>,
  config: MarkModelConfig,
  features: MlFeatures,
  graph: GraphFeatures | null,
  hours: number,
  rule: MlRuleFeatures,
  now: () => number = () => performance.now(),
): OneScoreResult {
  const model = oneScoreModel(models, config);
  try {
    const vector = mlV5FeatureVector(features, graph, hours, rule);
    const started = now();
    const probability = model.probability(vector);
    const score = toScore(probability, {
      open: config.marks[0].threshold,
      high: config.highThreshold as number,
    });
    const top = topFeatures(model, vector, 3);
    const inferenceMs = now() - started;
    return {
      modelId: config.modelId,
      probability,
      threshold: config.marks[0].threshold,
      score,
      level: levelOfScore(score),
      topFeatures: top,
      inferenceMs,
    };
  } catch (cause) {
    throw new OneScoreError('failed', { cause });
  }
}

const RULE_COLUMNS = [...ML_RULE_FEATURE_NAMES, ...ML_V5_EXTRA_FEATURE_NAMES] as const;

/** The seven raw columns as stored in `feature_snapshot.rule`: `NaN` is `null` there, JSON has no NaN. */
export type RuleSnapshot = Readonly<Record<(typeof RULE_COLUMNS)[number], number | null>>;

export function ruleColumnsToSnapshot(rule: MlRuleFeatures): RuleSnapshot {
  return Object.fromEntries(
    RULE_COLUMNS.map(name => [name, Number.isNaN(rule[name]) ? null : rule[name]]),
  ) as RuleSnapshot;
}

/**
 * Back to numbers for a later mark. Every column must be present, and be a finite number or `null`: a snapshot
 * missing one (a decision written before the one score) is refused, never scored with a made-up value.
 */
export function ruleColumnsFromSnapshot(raw: unknown): MlRuleFeatures {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new OneScoreError('failed');
  }
  const record = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const name of RULE_COLUMNS) {
    const value = record[name];
    if (value === null) out[name] = Number.NaN;
    else if (typeof value === 'number' && Number.isFinite(value)) out[name] = value;
    else throw new OneScoreError('failed');
  }
  return out as unknown as MlRuleFeatures;
}
