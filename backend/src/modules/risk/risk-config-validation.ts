import { BadRequestException } from '@nestjs/common';
import { parseRuleSet } from './config/rule-set';
import { MlModelRegistry } from './ml/ml-model-registry';
import { listMlModelIds } from './ml/model-files';
import { oneScoreModel } from './ml/one-score';

/** The models shipped with this build, read once: they cannot change while the process runs. */
let shipped: MlModelRegistry | undefined;
const shippedModels = (): MlModelRegistry => (shipped ??= MlModelRegistry.load());

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function keys(value: unknown, required: readonly string[]): void {
  if (
    !object(value) ||
    required.some(key => !Object.hasOwn(value, key)) ||
    Object.keys(value).some(key => !required.includes(key))
  ) {
    throw new BadRequestException('Invalid risk configuration');
  }
}

/**
 * Strict write boundary (BL-188). Only the one score exists (ML M10, ADR-21): `mode: 'model_only'`, the cuts of the
 * score (`thresholds`: 50 and 80) and the `model` block, with exactly the keys of `parseRuleSet`, which then runs
 * its own strict parse (the check the worker applies when it reads a version). The model must be one that ships
 * with this build (a file of `ml/models`), and its thresholds (open for every mark, HIGH) must be the ones of that
 * model file: the worker refuses to score with any other (`oneScoreModel`), so a version saved with other
 * thresholds would send every transfer to the DLQ.
 */
export function validateRiskConfig(raw: unknown): Record<string, unknown> {
  keys(raw, ['mode', 'thresholds', 'model']);
  if (!object(raw) || !object(raw.model))
    throw new BadRequestException('Invalid risk configuration');
  keys(raw.thresholds, ['medium', 'high']);
  keys(raw.model, ['enabled', 'modelId', 'marks', 'highThreshold']);
  if (typeof raw.model.modelId !== 'string' || !listMlModelIds().includes(raw.model.modelId)) {
    throw new BadRequestException('Invalid risk configuration');
  }
  try {
    oneScoreModel(shippedModels(), parseRuleSet(1, raw).model);
    return raw;
  } catch {
    throw new BadRequestException('Invalid risk configuration');
  }
}
