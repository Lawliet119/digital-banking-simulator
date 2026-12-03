import { ML_FEATURE_SETS } from './ml-features';

/**
 * A LightGBM `binary` model read from the JSON of `Booster.dump_model()` plus the `meta` block the
 * training notebook adds (ML M3), and scored by walking the trees. No library at runtime.
 *
 * Only what the notebook produces is accepted, and anything else is refused when the file is read,
 * never "approximately" scored: numerical splits `<=` with no missing-value handling, one tree per
 * iteration, sigmoid output. A model whose feature list differs from `ML_FEATURE_NAMES` is refused too,
 * so a worker cannot score with columns in another order.
 */

const MAX_DEPTH = 64;
const MAX_TREES = 20_000;
const MAX_NODES = 5_000_000;

export class InvalidMlModelError extends Error {
  constructor(readonly reason: string) {
    super(`Invalid ML model: ${reason}`);
    this.name = 'InvalidMlModelError';
  }
}

/** The `meta` block of `model.json`. */
export interface MlModelMeta {
  readonly modelId: string;
  readonly featureNames: readonly string[];
  readonly featureVersion: number;
  /** Probability at or above which the model would flag; chosen on the train part (ML M3). */
  readonly threshold: number;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (reason: string): never => {
  throw new InvalidMlModelError(reason);
};

/** The numerically stable logistic function. */
export function sigmoid(raw: number): number {
  if (raw >= 0) return 1 / (1 + Math.exp(-raw));
  const e = Math.exp(raw);
  return e / (1 + e);
}

/** What `TreeModel.contributions` returns: `bias + sum(values) === rawScore` up to rounding. */
export interface Contributions {
  readonly bias: number;
  /** In `ML_FEATURE_NAMES` order. */
  readonly values: readonly number[];
}

export class TreeModel {
  /** Node arrays of every tree, back to back; a leaf has `feature === -1`. */
  private constructor(
    readonly meta: MlModelMeta,
    private readonly roots: Int32Array,
    private readonly feature: Int32Array,
    private readonly threshold: Float64Array,
    private readonly left: Int32Array,
    private readonly right: Int32Array,
    /** Leaf: `leaf_value`. Internal node: the mean of its leaves weighted by `leaf_count` (the TreeSHAP expectation). */
    private readonly value: Float64Array,
  ) {}

  get treeCount(): number {
    return this.roots.length;
  }

  /** Reads and validates the parsed JSON of a model file. Throws `InvalidMlModelError`. */
  static fromDump(raw: unknown): TreeModel {
    if (!isObject(raw)) return fail('not an object');
    if (raw.objective !== 'binary sigmoid:1') return fail('objective is not "binary sigmoid:1"');
    if (raw.average_output !== false) return fail('average_output is not false');
    if (raw.num_class !== 1 || raw.num_tree_per_iteration !== 1)
      return fail('not a single-output model');
    const meta = TreeModel.readMeta(raw.meta);
    const expectedFeatures = meta.featureNames;
    if (JSON.stringify(raw.feature_names) !== JSON.stringify(expectedFeatures)) {
      return fail('feature_names differ from expected feature set');
    }
    if (raw.max_feature_idx !== expectedFeatures.length - 1) return fail('max_feature_idx');
    const trees = raw.tree_info;
    if (!Array.isArray(trees) || trees.length === 0 || trees.length > MAX_TREES) {
      return fail('tree_info');
    }

    const feature: number[] = [];
    const threshold: number[] = [];
    const left: number[] = [];
    const right: number[] = [];
    const value: number[] = [];
    const counts: number[] = [];
    const roots: number[] = [];

    /** Adds the subtree and returns its node index. Depth-bounded so a crafted file cannot recurse forever. */
    const add = (node: unknown, depth: number): number => {
      if (depth > MAX_DEPTH) return fail('tree too deep');
      if (!isObject(node)) return fail('node is not an object');
      if (feature.length > MAX_NODES) return fail('too many nodes');
      const index = feature.length;
      // Reserve the slot first so children get larger indexes than their parent.
      feature.push(-1);
      threshold.push(0);
      left.push(-1);
      right.push(-1);
      value.push(0);
      counts.push(0);
      if (node.split_feature === undefined) {
        const leaf = node.leaf_value;
        const count = node.leaf_count;
        if (typeof leaf !== 'number' || !Number.isFinite(leaf)) return fail('leaf_value');
        if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
          return fail('leaf_count');
        }
        value[index] = leaf;
        counts[index] = count;
        return index;
      }
      const f = node.split_feature;
      if (typeof f !== 'number' || !Number.isInteger(f) || f < 0 || f >= expectedFeatures.length) {
        return fail('split_feature');
      }
      if (typeof node.threshold !== 'number' || !Number.isFinite(node.threshold)) {
        return fail('threshold');
      }
      if (node.decision_type !== '<=') return fail('decision_type is not "<="');
      if (node.missing_type !== 'None') return fail('missing_type is not "None"');
      const l = add(node.left_child, depth + 1);
      const r = add(node.right_child, depth + 1);
      feature[index] = f;
      threshold[index] = node.threshold;
      left[index] = l;
      right[index] = r;
      counts[index] = counts[l] + counts[r];
      // Leaves of a node that was never reached carry a zero count; fall back to the plain mean.
      value[index] =
        counts[index] > 0
          ? (counts[l] * value[l] + counts[r] * value[r]) / counts[index]
          : (value[l] + value[r]) / 2;
      return index;
    };

    for (const tree of trees) {
      if (!isObject(tree)) return fail('tree is not an object');
      roots.push(add(tree.tree_structure, 0));
    }
    return new TreeModel(
      meta,
      Int32Array.from(roots),
      Int32Array.from(feature),
      Float64Array.from(threshold),
      Int32Array.from(left),
      Int32Array.from(right),
      Float64Array.from(value),
    );
  }

  private static readMeta(raw: unknown): MlModelMeta {
    if (!isObject(raw)) return fail('meta is missing');
    const { modelId, featureNames, featureVersion, threshold } = raw;
    if (typeof modelId !== 'string' || !/^[a-z0-9][a-z0-9._-]{2,63}$/.test(modelId)) {
      return fail('meta.modelId');
    }
    if (featureVersion !== 1 && featureVersion !== 2) {
      return fail('meta.featureVersion');
    }
    const expectedFeatures = ML_FEATURE_SETS[featureVersion];
    if (JSON.stringify(featureNames) !== JSON.stringify(expectedFeatures)) {
      return fail('meta.featureNames differ from expected feature set');
    }
    if (typeof threshold !== 'number' || !(threshold > 0 && threshold < 1)) {
      return fail('meta.threshold');
    }
    return { modelId, featureNames: expectedFeatures, featureVersion, threshold };
  }

  private check(x: ArrayLike<number>): void {
    const names = this.meta.featureNames;
    if (x.length !== names.length) {
      throw new RangeError(`Expected ${names.length} features, got ${x.length}`);
    }
    for (let i = 0; i < x.length; i++) {
      // LightGBM would turn NaN into 0 here; a feature that is not a finite number is a bug upstream.
      if (!Number.isFinite(x[i])) throw new RangeError(`Feature ${names[i]} is not finite`);
    }
  }

  /** Sum of the leaf values reached in every tree (the log-odds). */
  rawScore(x: ArrayLike<number>): number {
    this.check(x);
    let sum = 0;
    for (let t = 0; t < this.roots.length; t++) {
      let i = this.roots[t];
      while (this.feature[i] >= 0) {
        i = x[this.feature[i]] <= this.threshold[i] ? this.left[i] : this.right[i];
      }
      sum += this.value[i];
    }
    return sum;
  }

  /** Probability in (0, 1) from the sigmoid of the raw score. */
  probability(x: ArrayLike<number>): number {
    return sigmoid(this.rawScore(x));
  }

  /**
   * Contributions along the decision path (Saabas): at each split, the change of the expected value from the
   * node to the child that was taken is credited to the split's feature. Cheap and exact in sum
   * (`bias + sum(values) === rawScore`), though it is not the Shapley value of the notebook.
   */
  contributions(x: ArrayLike<number>): Contributions {
    this.check(x);
    const values = new Array<number>(this.meta.featureNames.length).fill(0);
    let bias = 0;
    for (let t = 0; t < this.roots.length; t++) {
      let i = this.roots[t];
      bias += this.value[i];
      while (this.feature[i] >= 0) {
        const f = this.feature[i];
        const child = x[f] <= this.threshold[i] ? this.left[i] : this.right[i];
        values[f] += this.value[child] - this.value[i];
        i = child;
      }
    }
    return { bias, values };
  }
}
