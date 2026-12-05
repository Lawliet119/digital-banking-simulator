/** PostgreSQL `int` maximum: the version number of a rule set must fit it. */
const MAX_VERSION = 2_147_483_647;

/** A rule set that cannot be used. The text names the field, never the value. */
export class InvalidRuleSetError extends Error {
  constructor(readonly field: string) {
    super(`Invalid risk rule set: ${field}`);
    this.name = 'InvalidRuleSetError';
  }
}

/** What a mark does. Under the one score every mark may open a flag. */
export type MarkRole = 'FLAG';

export interface MlMarkConfig {
  /** Hours after the transfer: 0, 24 or 168. Also the `as_of_hours` feature, whatever the demo clock does. */
  readonly hours: number;
  /** Probability at or above which the mark opens a flag (score 50); in (0, 1). The same at every mark. */
  readonly threshold: number;
  readonly role: MarkRole;
}

/**
 * The `model` block of the one score (ML M10): ONE model, scored at t = 0, 24 h and 168 h after the transfer, and
 * the only scorer. Its probability is mapped to a score from 0 to 100: the probability of `marks[*].threshold` is 50
 * (a flag opens), `highThreshold` is 80 (HIGH).
 */
export interface MarkModelConfig {
  readonly modelId: string;
  readonly marks: readonly MlMarkConfig[];
  /** The probability that maps to score 80 (HIGH). */
  readonly highThreshold: number;
}

/** One immutable version of the risk configuration: the one-score model and nothing else. */
export interface RuleSet {
  readonly version: number;
  readonly model: MarkModelConfig;
}

/** The marks of the one score, in order: the only combination the worker and the screens know. */
export const MARK_HOURS = [0, 24, 168] as const;

/** The id of a model file is also a file name, so it is a short lowercase token, never a path. */
export const ML_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;

/** The `mode` of a rule set: the model decides alone (ML M10). */
export const ONE_SCORE_MODE = 'model_only';

/** The levels are the cuts of the 0-100 score, fixed by the score map. */
export const ONE_SCORE_LEVELS = { medium: 50, high: 80 } as const;

/** The six legacy rules of versions 1 to 6 stay in the stored row of version 7, switched off. */
const LEGACY_RULE_IDS = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isProbability = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1;

function parseModel(raw: unknown): MarkModelConfig {
  if (!isObject(raw)) throw new InvalidRuleSetError('model');
  if (raw.enabled !== true) throw new InvalidRuleSetError('model.enabled');
  if (Object.keys(raw).sort().join(',') !== 'enabled,highThreshold,marks,modelId') {
    throw new InvalidRuleSetError('model');
  }
  const { modelId, marks, highThreshold } = raw;
  if (typeof modelId !== 'string' || !ML_MODEL_ID_PATTERN.test(modelId)) {
    throw new InvalidRuleSetError('model.modelId');
  }
  if (!Array.isArray(marks) || marks.length !== MARK_HOURS.length) {
    throw new InvalidRuleSetError('model.marks');
  }
  const parsed = marks.map((mark: unknown, index): MlMarkConfig => {
    const field = `model.marks[${index}]`;
    if (!isObject(mark) || Object.keys(mark).sort().join(',') !== 'hours,role,threshold') {
      throw new InvalidRuleSetError(field);
    }
    const { hours, threshold, role } = mark;
    if (hours !== MARK_HOURS[index]) throw new InvalidRuleSetError(`${field}.hours`);
    if (role !== 'FLAG') throw new InvalidRuleSetError(`${field}.role`);
    if (!isProbability(threshold)) throw new InvalidRuleSetError(`${field}.threshold`);
    return { hours: hours as number, threshold, role };
  });
  // One open threshold for all three marks, and a HIGH threshold above it.
  if (parsed.some(mark => mark.threshold !== parsed[0].threshold)) {
    throw new InvalidRuleSetError('model.marks');
  }
  if (!isProbability(highThreshold) || highThreshold <= parsed[0].threshold) {
    throw new InvalidRuleSetError('model.highThreshold');
  }
  return { modelId, marks: parsed, highThreshold };
}

/**
 * Turns the JSON of a `risk_rule_sets` row into a {@link RuleSet}. Only the one score exists (`mode: 'model_only'`,
 * cuts 50 and 80, the `model` block). Versions 1 to 6 (the six rules, the shadow and the three-mark models) were
 * removed with ADR-21: they stay in the table as history and are refused here, so a worker never scores with one.
 * The six `rules` of the stored row, when present, are read only to check that every one is switched off and weighs nothing.
 */
export function parseRuleSet(version: number, raw: unknown): RuleSet {
  if (!Number.isSafeInteger(version) || version < 1 || version > MAX_VERSION) {
    throw new InvalidRuleSetError('version');
  }
  if (!isObject(raw)) throw new InvalidRuleSetError('config');
  if (raw.mode !== ONE_SCORE_MODE) throw new InvalidRuleSetError('mode');
  const levels = raw.thresholds;
  if (
    !isObject(levels) ||
    levels.medium !== ONE_SCORE_LEVELS.medium ||
    levels.high !== ONE_SCORE_LEVELS.high
  ) {
    throw new InvalidRuleSetError('thresholds');
  }
  if (raw.rules !== undefined) {
    if (!isObject(raw.rules)) throw new InvalidRuleSetError('rules');
    for (const id of LEGACY_RULE_IDS) {
      const rule = raw.rules[id];
      if (!isObject(rule) || rule.enabled !== false || rule.weight !== 0) {
        throw new InvalidRuleSetError(`rules.${id}`);
      }
    }
  }
  if (raw.ml !== undefined || raw.delayedMl !== undefined) throw new InvalidRuleSetError('model');
  return { version, model: parseModel(raw.model) };
}
