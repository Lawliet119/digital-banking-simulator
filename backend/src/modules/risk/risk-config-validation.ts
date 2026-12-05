import { BadRequestException } from '@nestjs/common';
import { parseRuleSet } from './config/rule-set';
import { listMlModelIds } from './ml/model-files';

const RULE_KEYS: Record<string, readonly string[]> = {
  R1: ['enabled', 'weight', 'maxTransfers', 'windowMinutes'],
  R2: ['enabled', 'weight', 'medianMultiplier', 'historyDays', 'minHistory'],
  R3: ['enabled', 'weight', 'maxAccountAgeHoursExclusive', 'minAmountExclusive'],
  R4: ['enabled', 'weight', 'reverseWindowMinutes'],
  R5: ['enabled', 'weight', 'minNewRecipients', 'windowMinutes', 'noveltyDays'],
  R6: ['enabled', 'weight', 'minBalancePercent', 'minBalance'],
};
const RULE_IDS = Object.keys(RULE_KEYS);
const EXEMPTION_KEY = ['sameOwnerExempt'] as const;
const NO_OPTIONAL_KEYS: readonly string[] = [];
function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keys(value: unknown, required: readonly string[], optional: readonly string[] = []): void {
  if (
    !object(value) ||
    required.some(key => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))
  ) {
    throw new BadRequestException('Invalid risk configuration');
  }
}

/**
 * Strict write boundary (BL-188). Besides the exact key sets it runs `parseRuleSet`, the check the
 * worker applies when it reads a version, and that check asks each rule to accept its own
 * parameters: there is no second list of ranges to drift from the rules. Scoring is rules-only: a
 * version has no `ai` block, and `mode`, when given, can only be `rule_only`. `ml` is either
 * `{ enabled: false }` or the shadow block of ML M4 (`enabled`, `shadow: true`, a `modelId` that is a
 * shipped model, a `threshold` in (0, 1)). `delayedMl` takes the same block, and also `shadow: false`:
 * the 24-hour model then opens a flag after the transfer (ML M7), never a block. `model` (version 6, ML M9) is
 * the one model of three marks and replaces both; the strict parse of the marks is `parseRuleSet`'s.
 */
export function validateRiskConfig(raw: unknown): Record<string, unknown> {
  keys(raw, ['thresholds', 'rules'], ['mode', 'ml', 'delayedMl', 'model']);
  if (!object(raw)) throw new BadRequestException('Invalid risk configuration');
  // `model_only` is the one-score version (ML M10): the model is the only scorer, `parseRuleSet` checks the rest.
  if (Object.hasOwn(raw, 'mode') && raw.mode !== 'rule_only' && raw.mode !== 'model_only') {
    throw new BadRequestException('Invalid risk configuration');
  }
  keys(raw.thresholds, ['medium', 'high']);
  keys(raw.rules, RULE_IDS);
  if (!object(raw.rules)) throw new BadRequestException('Invalid risk configuration');
  for (const [id, expected] of Object.entries(RULE_KEYS)) {
    const optional = id === 'R5' || id === 'R6' ? EXEMPTION_KEY : NO_OPTIONAL_KEYS;
    keys(raw.rules[id], expected, optional);
  }
  for (const mlKey of ['ml', 'delayedMl'] as const) {
    if (Object.hasOwn(raw, mlKey)) {
      const block = raw[mlKey];
      if (!object(block)) throw new BadRequestException('Invalid risk configuration');
      if (block.enabled === true) {
        keys(block, ['enabled', 'shadow', 'modelId', 'threshold']);
        // A version can only name a model that ships with this build (the files of `ml/models`).
        if (typeof block.modelId !== 'string' || !listMlModelIds().includes(block.modelId)) {
          throw new BadRequestException('Invalid risk configuration');
        }
      } else {
        keys(block, ['enabled']);
        if (block.enabled !== false) throw new BadRequestException('Invalid risk configuration');
      }
    }
  }
  if (Object.hasOwn(raw, 'model')) {
    const block = raw.model;
    if (!object(block)) throw new BadRequestException('Invalid risk configuration');
    if (block.enabled === true) {
      keys(
        block,
        ['enabled', 'modelId', 'marks'],
        raw.mode === 'model_only' ? ['highThreshold'] : NO_OPTIONAL_KEYS,
      );
      // The model of a version is a shipped one of featureVersion 3, as for `ml` and `delayedMl`.
      if (typeof block.modelId !== 'string' || !listMlModelIds().includes(block.modelId)) {
        throw new BadRequestException('Invalid risk configuration');
      }
    } else {
      keys(block, ['enabled']);
      if (block.enabled !== false) throw new BadRequestException('Invalid risk configuration');
    }
  }
  try {
    parseRuleSet(1, raw);
    return raw;
  } catch {
    throw new BadRequestException('Invalid risk configuration');
  }
}
