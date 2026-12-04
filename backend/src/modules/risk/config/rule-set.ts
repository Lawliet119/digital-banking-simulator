import type { RuleId, RuleParams } from '../rules/rule';
import type { ScoringConfig } from '../scoring.service';
import { firstRuleRejectingParams } from './rule-params';

/** PostgreSQL `int` maximum: a flag's score, and so the sum of all weights, must fit it. */
const MAX_SCORE = 2_147_483_647;
const RULE_IDS: readonly RuleId[] = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'];

/** A rule set that cannot be used. The text names the field, never the value. */
export class InvalidRuleSetError extends Error {
  constructor(readonly field: string) {
    super(`Invalid risk rule set: ${field}`);
    this.name = 'InvalidRuleSetError';
  }
}

/**
 * The `ml` block of a version that turns the model on (ML M4). Only shadow mode exists: the model is
 * scored and recorded next to the decision, and never changes a score, a level or a flag.
 */
export interface MlShadowConfig {
  readonly modelId: string;
  /** The probability at or above which the model would have flagged; in (0, 1). */
  readonly threshold: number;
}

/**
 * The `delayedMl` block (ML M7, 24h mark). `live: false` is the shadow of version 4: the result is only
 * recorded. `live: true` (version 5, after the holdout of 2026-12-04) lets the worker open a flag at
 * t + 24h, or confirm the one the rules opened. Either way it never blocks or reverses a transfer.
 */
export interface DelayedMlConfig extends MlShadowConfig {
  readonly live: boolean;
}

/** One immutable version of the rule configuration, ready for `ScoringService`. */
export interface RuleSet extends ScoringConfig {
  readonly version: number;
  /** Present only when the version has `ml.enabled: true`; absent otherwise. */
  readonly ml?: MlShadowConfig;
  /** Present only when the version has `delayedMl.enabled: true` (ML M7, 24h mark). */
  readonly delayedMl?: DelayedMlConfig;
}

/** The id of a model file is also a file name, so it is a short lowercase token, never a path. */
export const ML_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{2,63}$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCount = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

/**
 * `ml: { enabled: false }` (or no `ml` at all) means no model. `enabled: true` needs a boolean `shadow`, a
 * `modelId` and a `threshold` in (0, 1). The t = 0 `ml` block has no mode but shadow, so for it
 * `shadow: false` is refused; only `delayedMl` may have `shadow: false` (it then flags at t + 24h).
 */
function parseMl(
  raw: unknown,
  field: 'ml' | 'delayedMl' = 'ml',
): (MlShadowConfig & { readonly shadow: boolean }) | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) throw new InvalidRuleSetError(field);
  const { enabled } = raw;
  if (typeof enabled !== 'boolean') throw new InvalidRuleSetError(`${field}.enabled`);
  const keys = Object.keys(raw).sort().join(',');
  if (!enabled) {
    if (keys !== 'enabled') throw new InvalidRuleSetError(field);
    return undefined;
  }
  if (keys !== 'enabled,modelId,shadow,threshold') throw new InvalidRuleSetError(field);
  const { shadow } = raw;
  if (typeof shadow !== 'boolean' || (field === 'ml' && shadow !== true)) {
    throw new InvalidRuleSetError(`${field}.shadow`);
  }
  const { modelId, threshold } = raw;
  if (typeof modelId !== 'string' || !ML_MODEL_ID_PATTERN.test(modelId)) {
    throw new InvalidRuleSetError(`${field}.modelId`);
  }
  if (
    typeof threshold !== 'number' ||
    !Number.isFinite(threshold) ||
    threshold <= 0 ||
    threshold >= 1
  ) {
    throw new InvalidRuleSetError(`${field}.threshold`);
  }
  return { modelId, threshold, shadow };
}

function parseRule(id: RuleId, raw: unknown): RuleParams {
  if (!isObject(raw)) throw new InvalidRuleSetError(`rules.${id}`);
  const { enabled, weight, ...rest } = raw;
  if (typeof enabled !== 'boolean') throw new InvalidRuleSetError(`rules.${id}.enabled`);
  if (!isCount(weight, 0, MAX_SCORE)) throw new InvalidRuleSetError(`rules.${id}.weight`);
  const thresholds: Record<string, number | string> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (key === 'sameOwnerExempt') {
      // Fixed in R5 and R6 code (guide §4.2); a version cannot switch the exemption off.
      if (value !== true) throw new InvalidRuleSetError(`rules.${id}.${key}`);
      continue;
    }
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
      thresholds[key] = value;
    else throw new InvalidRuleSetError(`rules.${id}.${key}`);
  }
  return { enabled, weight, thresholds };
}

/**
 * Turns the JSON of a `risk_rule_sets` row into a {@link RuleSet}. The row keeps each rule's
 * numbers flat next to `enabled` and `weight` (the seed of DBS-58); the rules read them from
 * `thresholds`, so everything but those two moves there.
 *
 * Strict (thresholds, weights, every rule present): a version that fails is an error, handled like a
 * rule fault by the consumer. Keys of versions written before scoring became rules-only (`mode`,
 * `ai`) are ignored: such a version scores with its rules, like every other.
 */
export function parseRuleSet(version: number, raw: unknown): RuleSet {
  if (!isCount(version, 1, MAX_SCORE)) throw new InvalidRuleSetError('version');
  if (!isObject(raw)) throw new InvalidRuleSetError('config');
  const levels = raw.thresholds;
  if (!isObject(levels)) throw new InvalidRuleSetError('thresholds');
  const { medium, high } = levels;
  if (!isCount(medium, 1, MAX_SCORE) || !isCount(high, 1, MAX_SCORE) || high <= medium)
    throw new InvalidRuleSetError('thresholds');
  if (!isObject(raw.rules)) throw new InvalidRuleSetError('rules');

  const rules = {} as Record<RuleId, RuleParams>;
  let ruleScoreCeiling = 0;
  for (const id of RULE_IDS) {
    rules[id] = parseRule(id, raw.rules[id]);
    ruleScoreCeiling += rules[id].weight;
  }
  if (ruleScoreCeiling > MAX_SCORE) throw new InvalidRuleSetError('rules.weight');
  // Each rule's own check of its parameters (required keys, string money, ranges): a version a
  // rule would throw on for every transfer is refused here, not scored into the DLQ.
  const rejecting = firstRuleRejectingParams(rules);
  if (rejecting !== undefined) throw new InvalidRuleSetError(`rules.${rejecting}`);

  const ml = parseMl(raw.ml, 'ml');
  const delayed = parseMl(raw.delayedMl, 'delayedMl');
  return {
    version,
    thresholds: { medium, high },
    rules,
    ...(ml ? { ml: { modelId: ml.modelId, threshold: ml.threshold } } : {}),
    ...(delayed
      ? {
          delayedMl: {
            modelId: delayed.modelId,
            threshold: delayed.threshold,
            live: !delayed.shadow,
          },
        }
      : {}),
  };
}
