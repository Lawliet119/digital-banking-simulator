import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listMlModelIds } from './model-files';
import { MlModelRegistry } from './ml-model-registry';
import { InvalidMlModelError } from './tree-model';

const REAL = 'lgbm-v5-20261205-s20261206';
const realText = readFileSync(join(__dirname, 'models', `${REAL}.json`), 'utf8');

describe('MlModelRegistry (ML M4): models are read once, at start, or the worker does not start', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbs-models-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const put = (name: string, text: string) => writeFileSync(join(dir, name), text);
  const mutated = (change: (dump: Record<string, unknown>) => void): string => {
    const dump = JSON.parse(realText) as Record<string, unknown>;
    change(dump);
    return JSON.stringify(dump);
  };

  it('TC-ML4-40 the models that ship with this build all load, and the shipped one scores', () => {
    const registry = MlModelRegistry.load();
    expect(registry.ids).toContain(REAL);
    expect(registry.ids).toEqual(listMlModelIds());
    expect(registry.ids).toEqual([REAL]); // only the model of the one score ships
    expect(registry.get(REAL)?.treeCount).toBe(211);
    expect(registry.get('nothing-here')).toBeUndefined();
  });

  it('TC-ML4-41 loads a model from any folder and ignores files that are not <id>.json', () => {
    put(`${REAL}.json`, realText);
    put('README.txt', 'not a model');
    put('notes.json.bak', '{}');
    const registry = MlModelRegistry.load(dir);
    expect(registry.ids).toEqual([REAL]);
  });

  it('TC-ML4-42 an empty or missing folder gives an empty registry (a rule set naming a model then fails per transfer, not at start)', () => {
    expect(MlModelRegistry.load(dir).ids).toEqual([]);
    expect(MlModelRegistry.load(join(dir, 'missing')).ids).toEqual([]);
  });

  it('TC-ML4-43 a model file that is not JSON stops the load', () => {
    put('broken-model.json', '{not json');
    expect(() => MlModelRegistry.load(dir)).toThrow(/broken-model\.json: unreadable or not JSON/);
  });

  it('TC-ML4-44 a model whose feature list differs from the one of its featureVersion stops the load', () => {
    put(
      `${REAL}.json`,
      mutated(dump => {
        const names = dump.feature_names as string[];
        [names[0], names[1]] = [names[1], names[0]];
      }),
    );
    expect(() => MlModelRegistry.load(dir)).toThrow(/feature_names differ/);
    put(
      `${REAL}.json`,
      mutated(dump => {
        (dump.meta as Record<string, unknown>).featureNames = ['amount_received'];
      }),
    );
    expect(() => MlModelRegistry.load(dir)).toThrow(/meta\.featureNames differ/);
  });

  it('TC-ML4-45 a file whose name differs from its meta.modelId stops the load', () => {
    put('another-name-1.json', realText);
    expect(() => MlModelRegistry.load(dir)).toThrow(
      /another-name-1\.json: meta\.modelId is "lgbm-v5-20261205-s20261206"/,
    );
  });

  it('TC-ML4-46 one bad file stops the whole load even when another model is fine', () => {
    put(`${REAL}.json`, realText);
    put(
      'zzz-bad-model.json',
      mutated(dump => (dump.objective = 'regression')),
    );
    expect(() => MlModelRegistry.load(dir)).toThrow(InvalidMlModelError);
  });

  it('TC-ML4-47 the failure names the file and the reason, never the file content', () => {
    put(
      'secretive-1.json',
      mutated(dump => (dump.average_output = true)),
    );
    try {
      MlModelRegistry.load(dir);
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as Error).message).toBe(
        'Invalid ML model: secretive-1.json: average_output is not false',
      );
    }
  });
});
