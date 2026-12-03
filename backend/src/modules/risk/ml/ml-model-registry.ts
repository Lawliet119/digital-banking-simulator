import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listMlModelIds, MODELS_DIR } from './model-files';
import { InvalidMlModelError, TreeModel } from './tree-model';

/**
 * Every model of `ml/models`, read and checked once when the worker starts. A file that cannot be read,
 * is not valid JSON, is not a model this walker supports, lists other features than
 * `ML_FEATURE_NAMES`, or whose `meta.modelId` differs from its file name makes `load` throw: the worker
 * does not start, and nothing is scored with a model that might read the wrong columns.
 */
export class MlModelRegistry {
  private constructor(private readonly models: ReadonlyMap<string, TreeModel>) {}

  static load(dir: string = MODELS_DIR): MlModelRegistry {
    const models = new Map<string, TreeModel>();
    for (const id of listMlModelIds(dir)) {
      const file = `${id}.json`;
      let model: TreeModel;
      try {
        model = TreeModel.fromDump(JSON.parse(readFileSync(join(dir, file), 'utf8')) as unknown);
      } catch (error) {
        const reason =
          error instanceof InvalidMlModelError ? error.reason : 'unreadable or not JSON';
        throw new InvalidMlModelError(`${file}: ${reason}`);
      }
      if (model.meta.modelId !== id) {
        throw new InvalidMlModelError(`${file}: meta.modelId is "${model.meta.modelId}"`);
      }
      models.set(id, model);
    }
    return new MlModelRegistry(models);
  }

  /** The model loaded under `modelId`, or `undefined` when this build does not ship it. */
  get(modelId: string): TreeModel | undefined {
    return this.models.get(modelId);
  }

  get ids(): string[] {
    return [...this.models.keys()].sort();
  }
}
