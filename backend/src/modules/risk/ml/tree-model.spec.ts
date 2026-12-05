import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ML_FEATURE_NAMES, ML_FEATURE_SETS, ML_V2_FEATURE_NAMES } from './ml-features';
import { InvalidMlModelError, sigmoid, TreeModel } from './tree-model';
import {
  ML_FEATURE_LABELS,
  ML_V2_FEATURE_LABELS,
  ML_V5_FEATURE_LABELS,
  topFeatures,
} from './explain';

const MODEL_ID = 'lgbm-v1-20261202';
const dir = __dirname;

/** The real model of ML M3 and the 1,000 rows LightGBM scored for it (the notebook's `golden.csv`). */
const dump = JSON.parse(readFileSync(join(dir, 'models', `${MODEL_ID}.json`), 'utf8')) as Record<
  string,
  unknown
>;
const golden = (() => {
  const lines = readFileSync(join(dir, 'testdata', `${MODEL_ID}.golden.csv`), 'utf8')
    .trim()
    .split('\n');
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    const cells = line.split(',');
    const row = Object.fromEntries(header.map((h, i) => [h, cells[i]]));
    return {
      x: ML_FEATURE_NAMES.map(name => Number(row[name])),
      probability: Number(row.probability),
      raw: Number(row.raw_score),
      shapTop: [row.shap_top1, row.shap_top2, row.shap_top3],
    };
  });
})();

const baseMeta = {
  modelId: 'tiny-test-1',
  featureNames: ML_FEATURE_NAMES,
  featureVersion: 1,
  threshold: 0.5,
};
const leaf = (value: number, count: number) => ({ leaf_value: value, leaf_count: count });
const split = (feature: number, threshold: number, l: unknown, r: unknown) => ({
  split_feature: feature,
  threshold,
  decision_type: '<=',
  missing_type: 'None',
  default_left: true,
  left_child: l,
  right_child: r,
});
/** Two trees: tree 0 splits `amount_received <= 100`, tree 1 splits `time_delta_seconds <= 60`. */
const tinyDump = (overrides: Record<string, unknown> = {}) => ({
  objective: 'binary sigmoid:1',
  average_output: false,
  num_class: 1,
  num_tree_per_iteration: 1,
  max_feature_idx: ML_FEATURE_NAMES.length - 1,
  feature_names: [...ML_FEATURE_NAMES],
  tree_info: [
    { tree_structure: split(0, 100, leaf(-2, 30), leaf(1, 10)) },
    { tree_structure: split(3, 60, leaf(0.5, 20), leaf(-0.5, 20)) },
  ],
  meta: baseMeta,
  ...overrides,
});
const vector = (overrides: Partial<Record<(typeof ML_FEATURE_NAMES)[number], number>> = {}) =>
  ML_FEATURE_NAMES.map(name => overrides[name] ?? 0);

describe('TreeModel (ML M4): the walker of a LightGBM dump', () => {
  it('TC-ML4-01 equals the probabilities and raw scores LightGBM computed for the 1,000 golden rows', () => {
    const model = TreeModel.fromDump(dump);
    expect(model.treeCount).toBe(178);
    expect(golden).toHaveLength(1000);
    let worstProbability = 0;
    let worstRaw = 0;
    for (const row of golden) {
      worstProbability = Math.max(
        worstProbability,
        Math.abs(model.probability(row.x) - row.probability),
      );
      worstRaw = Math.max(worstRaw, Math.abs(model.rawScore(row.x) - row.raw));
    }
    // The plan asks for 1e-6; the walker is in fact exact to rounding.
    expect(worstProbability).toBeLessThan(1e-6);
    expect(worstRaw).toBeLessThan(1e-9);
  });

  it('TC-ML4-02 the golden rows include fraud-like and ordinary rows, so the check is not one-sided', () => {
    const above = golden.filter(row => row.probability >= 0.5).length;
    expect(above).toBeGreaterThan(300);
    expect(golden.length - above).toBeGreaterThan(300);
  });

  it('TC-ML4-03 reads the model id and threshold from the meta block', () => {
    const model = TreeModel.fromDump(dump);
    expect(model.meta.modelId).toBe(MODEL_ID);
    expect(model.meta.featureVersion).toBe(1);
    expect(model.meta.threshold).toBeCloseTo(0.005394810875904343, 15);
    expect(model.meta.featureNames).toEqual(ML_FEATURE_NAMES);
  });

  it('TC-ML4-04 a value equal to the threshold goes left (LightGBM "<=")', () => {
    const model = TreeModel.fromDump(tinyDump());
    // tree 0: 100 -> left (-2); 100.0000001 -> right (1); tree 1 with time 0 -> left (0.5)
    expect(model.rawScore(vector({ amount_received: 100 }))).toBeCloseTo(-2 + 0.5, 12);
    expect(model.rawScore(vector({ amount_received: 100.0000001 }))).toBeCloseTo(1 + 0.5, 12);
    expect(model.rawScore(vector({ time_delta_seconds: 60 }))).toBeCloseTo(-2 + 0.5, 12);
    expect(model.rawScore(vector({ time_delta_seconds: 61 }))).toBeCloseTo(-2 - 0.5, 12);
  });

  it('TC-ML4-05 probability is the sigmoid of the raw score and stays inside (0, 1)', () => {
    const model = TreeModel.fromDump(tinyDump());
    const x = vector({ amount_received: 500 });
    expect(model.probability(x)).toBeCloseTo(1 / (1 + Math.exp(-model.rawScore(x))), 15);
    expect(sigmoid(800)).toBe(1);
    expect(sigmoid(-800)).toBe(0);
    expect(sigmoid(0)).toBe(0.5);
    for (const row of golden) {
      const p = model.probability(row.x);
      expect(p).toBeGreaterThanOrEqual(0);
      expect(p).toBeLessThanOrEqual(1);
    }
  });

  it('TC-ML4-06 contributions add up to the raw score (bias plus every feature)', () => {
    const model = TreeModel.fromDump(dump);
    for (const row of golden.slice(0, 200)) {
      const { bias, values } = model.contributions(row.x);
      const sum = bias + values.reduce((a, b) => a + b, 0);
      expect(Math.abs(sum - model.rawScore(row.x))).toBeLessThan(1e-9);
    }
  });

  it('TC-ML4-07 on the tiny model the contribution of a split is the change of expectation to the child taken', () => {
    const model = TreeModel.fromDump(tinyDump());
    // tree 0 expectation (30*-2 + 10*1)/40 = -1.25; leaf -2 -> contribution -0.75 to amount_received
    // tree 1 expectation (20*0.5 + 20*-0.5)/40 = 0; leaf 0.5 -> contribution +0.5 to time_delta_seconds
    const { bias, values } = model.contributions(
      vector({ amount_received: 10, time_delta_seconds: 5 }),
    );
    expect(bias).toBeCloseTo(-1.25, 12);
    expect(values[ML_FEATURE_NAMES.indexOf('amount_received')]).toBeCloseTo(-0.75, 12);
    expect(values[ML_FEATURE_NAMES.indexOf('time_delta_seconds')]).toBeCloseTo(0.5, 12);
    expect(values.filter(v => v !== 0)).toHaveLength(2);
  });

  it('TC-ML4-08 refuses anything but what the notebook produces', () => {
    const cases: [string, Record<string, unknown>][] = [
      ['objective', { objective: 'regression' }],
      ['objective with another sigmoid', { objective: 'binary sigmoid:2' }],
      ['average_output', { average_output: true }],
      ['multi-class', { num_class: 3 }],
      ['several trees per iteration', { num_tree_per_iteration: 2 }],
      ['feature_names order', { feature_names: [...ML_FEATURE_NAMES].reverse() }],
      ['feature_names length', { feature_names: ML_FEATURE_NAMES.slice(0, 14) }],
      ['max_feature_idx', { max_feature_idx: 3 }],
      ['no trees', { tree_info: [] }],
      ['no meta', { meta: undefined }],
      [
        'meta.featureNames',
        { meta: { ...baseMeta, featureNames: ML_FEATURE_NAMES.slice().reverse() } },
      ],
      ['meta.modelId path traversal', { meta: { ...baseMeta, modelId: '../secret' } }],
      ['meta.threshold 0', { meta: { ...baseMeta, threshold: 0 } }],
      ['meta.threshold 1', { meta: { ...baseMeta, threshold: 1 } }],
      ['meta.featureVersion', { meta: { ...baseMeta, featureVersion: 1.5 } }],
    ];
    for (const [name, overrides] of cases) {
      expect(() => TreeModel.fromDump(tinyDump(overrides))).toThrow(InvalidMlModelError);
      expect(name).toBeTruthy();
    }
    expect(() => TreeModel.fromDump(null)).toThrow(InvalidMlModelError);
    expect(() => TreeModel.fromDump([])).toThrow(InvalidMlModelError);
  });

  it('TC-ML4-09 refuses unsupported or corrupt nodes', () => {
    const tree = (node: unknown) => tinyDump({ tree_info: [{ tree_structure: node }] });
    const bad: unknown[] = [
      split(15, 1, leaf(0, 1), leaf(0, 1)), // feature out of range
      split(-1, 1, leaf(0, 1), leaf(0, 1)),
      split(0.5, 1, leaf(0, 1), leaf(0, 1)),
      { ...split(0, 1, leaf(0, 1), leaf(0, 1)), threshold: 'x' },
      { ...split(0, 1, leaf(0, 1), leaf(0, 1)), threshold: Infinity },
      { ...split(0, 1, leaf(0, 1), leaf(0, 1)), decision_type: '==' },
      { ...split(0, 1, leaf(0, 1), leaf(0, 1)), missing_type: 'Other' },
      { ...split(0, 1, leaf(0, 1), leaf(0, 1)), missing_type: 'NaN', default_left: 'yes' },
      { ...split(0, 1, leaf(0, 1), leaf(0, 1)), missing_type: 'Zero', default_left: undefined },
      split(0, 1, leaf(Number.NaN, 1), leaf(0, 1)),
      split(0, 1, leaf(0, -1), leaf(0, 1)),
      split(0, 1, leaf(0, 1), undefined),
      'not a node',
    ];
    for (const node of bad)
      expect(() => TreeModel.fromDump(tree(node))).toThrow(InvalidMlModelError);
  });

  it('TC-ML4-10 refuses a tree deeper than the bound instead of recursing forever', () => {
    let node: unknown = leaf(0, 1);
    for (let i = 0; i < 80; i++) node = split(0, 1, node, leaf(0, 1));
    expect(() => TreeModel.fromDump(tinyDump({ tree_info: [{ tree_structure: node }] }))).toThrow(
      /too deep/,
    );
  });

  it('TC-ML4-11 a feature vector of the wrong length or with a non-finite value is a bug, not a score', () => {
    const model = TreeModel.fromDump(tinyDump());
    expect(() => model.rawScore([1, 2, 3])).toThrow(RangeError);
    expect(() => model.probability(vector({ amount_received: Number.NaN }))).toThrow(RangeError);
    expect(() => model.contributions(vector({ amount_log: Infinity }))).toThrow(RangeError);
  });

  it('TC-ML4-12 inference is far below 5 ms per transfer (gate: model < 5 ms)', () => {
    const model = TreeModel.fromDump(dump);
    for (const row of golden.slice(0, 50)) model.probability(row.x); // warm up
    const started = process.hrtime.bigint();
    let sink = 0;
    for (const row of golden) sink += model.probability(row.x);
    const perRowMs = Number(process.hrtime.bigint() - started) / 1e6 / golden.length;
    expect(sink).toBeGreaterThan(0);
    expect(perRowMs).toBeLessThan(5);
  });
});

describe('topFeatures (ML M4): the three features that moved a score most', () => {
  it('TC-ML4-20 returns three entries, largest absolute contribution first, with a Vietnamese label each', () => {
    const model = TreeModel.fromDump(dump);
    for (const row of golden.slice(0, 100)) {
      const top = topFeatures(model, row.x);
      expect(top).toHaveLength(3);
      const magnitudes = top.map(t => Math.abs(t.contribution));
      expect([...magnitudes].sort((a, b) => b - a)).toEqual(magnitudes);
      for (const entry of top) expect(entry.label).toBe(ML_V5_FEATURE_LABELS[entry.feature]);
    }
  });

  it('TC-ML4-21 every feature has a non-empty, distinct label', () => {
    const labels = ML_FEATURE_NAMES.map(name => ML_FEATURE_LABELS[name]);
    expect(labels.every(label => label.length > 3)).toBe(true);
    expect(new Set(labels).size).toBe(ML_FEATURE_NAMES.length);
    expect(Object.keys(ML_FEATURE_LABELS).sort()).toEqual([...ML_FEATURE_NAMES].sort());
  });

  it('TC-ML4-22 ties keep the order of ML_FEATURE_NAMES, so the answer never varies between runs', () => {
    const model = TreeModel.fromDump(tinyDump({ tree_info: [{ tree_structure: leaf(0.3, 5) }] }));
    // A single leaf: every contribution is 0, so the first three names come back.
    expect(topFeatures(model, vector()).map(t => t.feature)).toEqual(ML_FEATURE_NAMES.slice(0, 3));
  });

  it('TC-ML4-23 the top feature agrees with the notebook SHAP top feature on most golden rows (real number: 84.0%)', () => {
    const model = TreeModel.fromDump(dump);
    let same = 0;
    for (const row of golden) {
      if (topFeatures(model, row.x)[0].feature === row.shapTop[0]) same++;
    }
    const share = same / golden.length;
    // The plan aims at 90% and says to write the real number down when it is lower (it is: 84.0% on
    // the golden rows). This floor only catches a regression; it is not the plan's gate.
    expect(share).toBeGreaterThanOrEqual(0.8);
  });

  it('TC-M7-10 supports featureVersion 2 (20 features) models and explains graph feature contributions in Vietnamese', () => {
    const v2Dump = {
      objective: 'binary sigmoid:1',
      average_output: false,
      num_class: 1,
      num_tree_per_iteration: 1,
      max_feature_idx: ML_V2_FEATURE_NAMES.length - 1,
      feature_names: [...ML_V2_FEATURE_NAMES],
      tree_info: [
        // split on cycle_length (index 15): <= 2 -> -2.0, > 2 -> +3.0
        { tree_structure: split(15, 2, leaf(-2.0, 90), leaf(3.0, 10)) },
        // split on forwarded_amount_match (index 18): <= 0 -> -0.5, > 0 -> +1.5
        { tree_structure: split(18, 0, leaf(-0.5, 80), leaf(1.5, 20)) },
      ],
      meta: {
        modelId: 'lgbm-v2-test',
        featureNames: [...ML_V2_FEATURE_NAMES],
        featureVersion: 2,
        threshold: 0.5,
      },
    };
    const model = TreeModel.fromDump(v2Dump);
    expect(model.meta.featureVersion).toBe(2);
    expect(model.meta.featureNames).toHaveLength(20);

    const v2Vec = (overrides: Partial<Record<(typeof ML_V2_FEATURE_NAMES)[number], number>> = {}) =>
      ML_V2_FEATURE_NAMES.map(name => overrides[name] ?? 0);

    const cycleVec = v2Vec({ cycle_length: 3, forwarded_amount_match: 1 });
    expect(model.rawScore(cycleVec)).toBeCloseTo(4.5, 12);
    expect(model.probability(cycleVec)).toBeCloseTo(sigmoid(4.5), 12);

    const { bias, values } = model.contributions(cycleVec);
    expect(values).toHaveLength(20);
    expect(bias + values.reduce((a, b) => a + b, 0)).toBeCloseTo(model.rawScore(cycleVec), 9);

    const top = topFeatures(model, cycleVec, 2);
    expect(top[0].feature).toBe('cycle_length');
    expect(top[0].label).toBe(ML_V2_FEATURE_LABELS.cycle_length);
    expect(top[1].feature).toBe('forwarded_amount_match');
    expect(top[1].label).toBe(ML_V2_FEATURE_LABELS.forwarded_amount_match);

    // Rejects wrong vector length (e.g., passing 15-feature vector to a v2 model).
    expect(() => model.probability(vector())).toThrow(RangeError);
    // Rejects unsupported featureVersion 3 or v2 model with 15 features.
    expect(() =>
      TreeModel.fromDump({ ...v2Dump, meta: { ...v2Dump.meta, featureVersion: 3 } }),
    ).toThrow(InvalidMlModelError);
    expect(() =>
      TreeModel.fromDump({ ...tinyDump(), meta: { ...baseMeta, featureVersion: 2 } }),
    ).toThrow(InvalidMlModelError);
  });

  it('TC-M7-11 every v2 feature has a non-empty, distinct Vietnamese label', () => {
    const labels = ML_V2_FEATURE_NAMES.map(name => ML_V2_FEATURE_LABELS[name]);
    expect(labels.every(label => label.length > 3)).toBe(true);
    expect(new Set(labels).size).toBe(ML_V2_FEATURE_NAMES.length);
    expect(Object.keys(ML_V2_FEATURE_LABELS).sort()).toEqual([...ML_V2_FEATURE_NAMES].sort());
  });

  it('TC-M7-12 real trained lgbm-v2-20261203 (20 features) matches Python LightGBM on all 1,000 golden rows', () => {
    const v2Id = 'lgbm-v2-20261203';
    const v2Dump = JSON.parse(readFileSync(join(dir, 'models', `${v2Id}.json`), 'utf8')) as Record<
      string,
      unknown
    >;
    const v2Model = TreeModel.fromDump(v2Dump);
    expect(v2Model.meta.modelId).toBe(v2Id);
    expect(v2Model.meta.featureVersion).toBe(2);
    expect(v2Model.meta.featureNames).toEqual(ML_V2_FEATURE_NAMES);
    expect(v2Model.meta.threshold).toBeCloseTo(0.10508542398757115, 15);
    expect(v2Model.treeCount).toBeGreaterThan(10);

    const lines = readFileSync(join(dir, 'testdata', `${v2Id}.golden.csv`), 'utf8')
      .trim()
      .split('\n');
    const header = lines[0].split(',');
    const rows = lines.slice(1).map(line => {
      const cells = line.split(',');
      const row = Object.fromEntries(header.map((h, i) => [h, cells[i]]));
      return {
        x: ML_V2_FEATURE_NAMES.map(name => Number(row[name])),
        probability: Number(row.probability),
        raw: Number(row.raw_score),
      };
    });
    expect(rows).toHaveLength(1000);

    let worstProb = 0;
    let worstRaw = 0;
    for (const row of rows) {
      worstProb = Math.max(worstProb, Math.abs(v2Model.probability(row.x) - row.probability));
      worstRaw = Math.max(worstRaw, Math.abs(v2Model.rawScore(row.x) - row.raw));
    }
    expect(worstProb).toBeLessThan(1e-6);
    expect(worstRaw).toBeLessThan(1e-9);

    for (const row of rows.slice(0, 100)) {
      const { bias, values } = v2Model.contributions(row.x);
      expect(values).toHaveLength(20);
      expect(
        Math.abs(bias + values.reduce((a, b) => a + b, 0) - v2Model.rawScore(row.x)),
      ).toBeLessThan(1e-9);
    }
  });
});

/** ML M9: one model for the three marks. Its five graph columns are NaN at t=0 (no graph yet). */
describe('TreeModel (ML M9): missing values and featureVersion 3', () => {
  const V3_ID = 'lgbm-v3-20261204';
  const v3Dump = JSON.parse(readFileSync(join(dir, 'models', `${V3_ID}.json`), 'utf8')) as Record<
    string,
    unknown
  >;
  const v3Golden = (() => {
    const lines = readFileSync(join(dir, 'testdata', `${V3_ID}.golden.csv`), 'utf8')
      .trim()
      .split('\n');
    const header = lines[0].split(',');
    return lines.slice(1).map(line => {
      const row = Object.fromEntries(line.split(',').map((cell, i) => [header[i], cell]));
      return {
        x: ML_FEATURE_SETS[3].map(name => Number(row[name])),
        probability: Number(row.probability),
        raw: Number(row.raw_score),
      };
    });
  })();
  const graphStart = ML_FEATURE_NAMES.length;

  /** One tree, one split on `feature` with the given missing-value handling. */
  const missingDump = (
    missingType: string,
    defaultLeft: boolean,
    names: readonly string[] = ML_V2_FEATURE_NAMES,
    version: 1 | 2 | 3 = 2,
  ) => ({
    objective: 'binary sigmoid:1',
    average_output: false,
    num_class: 1,
    num_tree_per_iteration: 1,
    max_feature_idx: names.length - 1,
    feature_names: [...names],
    tree_info: [
      {
        tree_structure: {
          ...split(graphStart, 2, leaf(-1, 10), leaf(3, 10)),
          missing_type: missingType,
          default_left: defaultLeft,
        },
      },
    ],
    meta: {
      modelId: 'tiny-miss-1',
      featureNames: [...names],
      featureVersion: version,
      threshold: 0.5,
    },
  });
  const v2Vector = (cycleLength: number) =>
    ML_V2_FEATURE_NAMES.map((_, i) => (i === graphStart ? cycleLength : 0));

  it('TC-M9-01 equals LightGBM 4.7 to 1e-12 on the 200 golden rows, 86 of them with NaN graph columns', () => {
    const model = TreeModel.fromDump(v3Dump);
    expect(model.meta.featureVersion).toBe(3);
    expect(model.meta.featureNames).toEqual(ML_FEATURE_SETS[3]);
    expect(model.treeCount).toBe(202);
    expect(v3Golden).toHaveLength(200);
    expect(v3Golden.filter(row => row.x.some(Number.isNaN))).toHaveLength(86);
    let worstProbability = 0;
    let worstRaw = 0;
    for (const row of v3Golden) {
      worstProbability = Math.max(
        worstProbability,
        Math.abs(model.probability(row.x) - row.probability),
      );
      worstRaw = Math.max(worstRaw, Math.abs(model.rawScore(row.x) - row.raw));
    }
    expect(worstProbability).toBeLessThan(1e-12);
    expect(worstRaw).toBeLessThan(1e-12);
  });

  it('TC-M9-02 reads the three marks and their thresholds from the meta block', () => {
    const model = TreeModel.fromDump(v3Dump);
    expect(model.meta.marks).toEqual([
      { hours: 0, threshold: 0.0016464291365832246 },
      { hours: 24, threshold: 0.014607583145735136 },
      { hours: 168, threshold: 0.014607583145735136 },
    ]);
    expect(model.meta.threshold).toBe(0.014607583145735136);
  });

  it('TC-M9-03 contributions add up to the raw score on rows with NaN, and NaN features get a share', () => {
    const model = TreeModel.fromDump(v3Dump);
    let nanWithShare = 0;
    for (const row of v3Golden) {
      const { bias, values } = model.contributions(row.x);
      expect(
        Math.abs(bias + values.reduce((a, b) => a + b, 0) - model.rawScore(row.x)),
      ).toBeLessThan(1e-9);
      if (row.x.some(Number.isNaN) && values.slice(graphStart, graphStart + 5).some(v => v !== 0)) {
        nanWithShare++;
      }
    }
    expect(nanWithShare).toBeGreaterThan(20);
  });

  it('TC-M9-04 missing_type NaN sends NaN the default way and every other value by "<="', () => {
    const left = TreeModel.fromDump(missingDump('NaN', true));
    const right = TreeModel.fromDump(missingDump('NaN', false));
    expect(left.rawScore(v2Vector(Number.NaN))).toBe(-1);
    expect(right.rawScore(v2Vector(Number.NaN))).toBe(3);
    for (const model of [left, right]) {
      expect(model.rawScore(v2Vector(2))).toBe(-1);
      expect(model.rawScore(v2Vector(2.0000001))).toBe(3);
      expect(model.rawScore(v2Vector(0))).toBe(-1);
    }
  });

  it('TC-M9-05 missing_type Zero sends zero the default way (LightGBM kZeroThreshold)', () => {
    const left = TreeModel.fromDump(missingDump('Zero', true));
    const right = TreeModel.fromDump(missingDump('Zero', false));
    expect(left.rawScore(v2Vector(0))).toBe(-1);
    expect(right.rawScore(v2Vector(0))).toBe(3);
    expect(right.rawScore(v2Vector(1e-36))).toBe(3);
    // A value that is not zero goes by "<=" whatever the default says.
    expect(right.rawScore(v2Vector(1))).toBe(-1);
    expect(left.rawScore(v2Vector(3))).toBe(3);
  });

  it('TC-M9-06 NaN is valid only in a column that has missing_type NaN', () => {
    const model = TreeModel.fromDump(v3Dump);
    const ok = v3Golden.find(row => row.x.slice(graphStart, graphStart + 5).every(Number.isNaN))!;
    expect(() => model.probability(ok.x)).not.toThrow();
    for (let i = 0; i < ML_FEATURE_SETS[3].length; i++) {
      if (i >= graphStart && i < graphStart + 5) continue;
      const x = ok.x.slice();
      x[i] = Number.NaN;
      expect(() => model.probability(x)).toThrow(RangeError);
      expect(() => model.contributions(x)).toThrow(RangeError);
    }
    const x = ok.x.slice();
    x[graphStart] = Number.POSITIVE_INFINITY;
    expect(() => model.probability(x)).toThrow(RangeError);
  });

  it('TC-M9-07 a model that mixes missing types on one column is refused', () => {
    const dumpMixed = missingDump('NaN', true);
    (dumpMixed.tree_info as unknown[]).push({
      tree_structure: split(graphStart, 1, leaf(0, 1), leaf(1, 1)), // None on the same column
    });
    expect(() => TreeModel.fromDump(dumpMixed)).toThrow(/mixes missing types/);
  });

  it('TC-M9-08 featureVersion 3 needs the marks and thresholds of the experiment', () => {
    const meta = v3Dump.meta as Record<string, unknown>;
    const bad: Record<string, unknown>[] = [
      { ...meta, marks: [0, 24] },
      { ...meta, marks: [0, 24, 168, 336] },
      { ...meta, thresholds: undefined },
      { ...meta, thresholds: { '0': 0.1, '24': 0.2 } },
      { ...meta, thresholds: { '0': 0.1, '24': 0.2, '168': 1 } },
      { ...meta, thresholds: { '0': 0, '24': 0.2, '168': 0.2 } },
    ];
    for (const m of bad) {
      expect(() => TreeModel.fromDump({ ...v3Dump, meta: m })).toThrow(InvalidMlModelError);
    }
  });
});
