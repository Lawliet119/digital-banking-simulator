import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Where the trained models live: one JSON file per model, named after its `modelId`
 * (`lgbm-v1-20261202.json`). The folder is copied into `dist` by `nest-cli.json`, so a model is part of
 * the image and a rule set can only name a model that shipped with it.
 */
export const MODELS_DIR = join(__dirname, 'models');

/** The ids of the model files in `dir`, sorted. Anything that is not `<id>.json` is ignored. */
export function listMlModelIds(dir: string = MODELS_DIR): string[] {
  try {
    return readdirSync(dir)
      .filter(name => name.endsWith('.json'))
      .map(name => name.slice(0, -'.json'.length))
      .sort();
  } catch {
    return [];
  }
}
