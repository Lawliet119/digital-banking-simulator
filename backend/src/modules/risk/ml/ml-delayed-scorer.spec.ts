import type { RuleSet } from '../config/rule-set';
import type { GraphFeatures } from '../graph/graph-features';
import type { RuleSetRepository } from '../config/rule-set.repository';
import { ML_FEATURE_NAMES, ML_V2_FEATURE_NAMES, type MlFeatures } from './ml-features';
import { MlDelayedShadowScorer } from './ml-delayed-scorer';
import type { MlModelRegistry } from './ml-model-registry';
import { TreeModel } from './tree-model';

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

const SAMPLE_HIST: MlFeatures = {
  amount_received: 1_000_000,
  amount_log: Math.log(1_000_000),
  time_of_day_risk: 0,
  time_delta_seconds: -1,
  velocity_count_1m: 1,
  velocity_count_1h: 1,
  velocity_sum_amount_1h: 1_000_000,
  velocity_spike_ratio: 1,
  amount_diff: 0,
  amount_diff_ratio: 0,
  unique_recipients_1h: 1,
  unique_recipients_24h: 1,
  unique_senders_to_account_24h: 1,
  is_first_time_interaction: 1,
  in_out_ratio: 0,
};

function makeV2Model(modelId = 'lgbm-v2-20261203'): TreeModel {
  return TreeModel.fromDump({
    objective: 'binary sigmoid:1',
    average_output: false,
    num_class: 1,
    num_tree_per_iteration: 1,
    max_feature_idx: ML_V2_FEATURE_NAMES.length - 1,
    feature_names: [...ML_V2_FEATURE_NAMES],
    tree_info: [{ tree_structure: split(15, 2, leaf(-2.5, 90), leaf(2.5, 10)) }],
    meta: {
      modelId,
      featureNames: [...ML_V2_FEATURE_NAMES],
      featureVersion: 2,
      threshold: 0.5,
    },
  });
}

function makeV1Model(modelId = 'lgbm-v1-20261202'): TreeModel {
  return TreeModel.fromDump({
    objective: 'binary sigmoid:1',
    average_output: false,
    num_class: 1,
    num_tree_per_iteration: 1,
    max_feature_idx: ML_FEATURE_NAMES.length - 1,
    feature_names: [...ML_FEATURE_NAMES],
    tree_info: [{ tree_structure: split(0, 100, leaf(-1, 50), leaf(1, 50)) }],
    meta: {
      modelId,
      featureNames: [...ML_FEATURE_NAMES],
      featureVersion: 1,
      threshold: 0.5,
    },
  });
}

describe('MlDelayedShadowScorer (ML M7)', () => {
  it('returns null when current rule set has no delayedMl block', async () => {
    const scorer = new MlDelayedShadowScorer(
      { current: () => Promise.resolve({ version: 3 } as RuleSet) } as unknown as RuleSetRepository,
      { get: () => makeV2Model() } as unknown as MlModelRegistry,
    );
    const result = await scorer.scoreDelayed({
      transferId: '00000000-0000-4000-8000-000000000001',
      asOfMs: 86_400_000,
      historical: SAMPLE_HIST,
      graph: {
        inGraph: true,
        cycleLength: 3,
        parallelMuleCount: 0,
        dwellTimeMin: 60,
        forwardedAmountMatch: 1,
        receiverOnwardReach7d: 2,
      },
    });
    expect(result).toBeNull();
  });

  it('scores a 20-feature v2 model with graph features and returns Vietnamese explanations', async () => {
    const model = makeV2Model('lgbm-v2-20261203');
    const scorer = new MlDelayedShadowScorer(
      {
        current: () =>
          Promise.resolve({
            version: 4,
            delayedMl: { modelId: 'lgbm-v2-20261203', threshold: 0.5 },
          } as RuleSet),
      } as unknown as RuleSetRepository,
      {
        get: (id: string) => (id === 'lgbm-v2-20261203' ? model : undefined),
      } as unknown as MlModelRegistry,
    );

    const cycleResult = await scorer.scoreDelayed({
      transferId: '00000000-0000-4000-8000-000000000002',
      asOfMs: 86_400_000,
      historical: SAMPLE_HIST,
      graph: {
        inGraph: true,
        cycleLength: 3,
        parallelMuleCount: 0,
        dwellTimeMin: 120,
        forwardedAmountMatch: 1,
        receiverOnwardReach7d: 2,
      },
    });
    expect(cycleResult).not.toBeNull();
    expect(cycleResult!.wouldFlag).toBe(true);
    expect(cycleResult!.probability).toBeGreaterThan(0.9);
    expect(cycleResult!.topFeatures[0].feature).toBe('cycle_length');

    const familyLoopResult = await scorer.scoreDelayed({
      transferId: '00000000-0000-4000-8000-000000000003',
      asOfMs: 86_400_000,
      historical: SAMPLE_HIST,
      graph: {
        inGraph: true,
        cycleLength: 0,
        parallelMuleCount: 0,
        dwellTimeMin: -1,
        forwardedAmountMatch: 0,
        receiverOnwardReach7d: 0,
      },
    });
    expect(familyLoopResult!.wouldFlag).toBe(false);
    expect(familyLoopResult!.probability).toBeLessThan(0.1);
  });

  it('refuses a v1 (15-feature) model configured in delayedMl', async () => {
    const v1 = makeV1Model('lgbm-v1-20261202');
    const scorer = new MlDelayedShadowScorer(
      {
        current: () =>
          Promise.resolve({
            version: 4,
            delayedMl: { modelId: 'lgbm-v1-20261202', threshold: 0.5 },
          } as RuleSet),
      } as unknown as RuleSetRepository,
      { get: () => v1 } as unknown as MlModelRegistry,
    );
    await expect(
      scorer.scoreDelayed({
        transferId: '00000000-0000-4000-8000-000000000004',
        asOfMs: 86_400_000,
        historical: SAMPLE_HIST,
        graph: {
          inGraph: false,
          cycleLength: 0,
          parallelMuleCount: 0,
          dwellTimeMin: -1,
          forwardedAmountMatch: 0,
          receiverOnwardReach7d: 0,
        },
      }),
    ).rejects.toThrow(/featureVersion 1, expected 2/);
  });
});

describe('ML M9 MlDelayedShadowScorer under the three-mark model (version 6)', () => {
  const HOURS = ML_V2_FEATURE_NAMES.length + 1;
  const NAMES = [...ML_V2_FEATURE_NAMES, 'as_of_hours'];
  const GRAPH: GraphFeatures = {
    inGraph: true,
    cycleLength: 3,
    parallelMuleCount: 0,
    dwellTimeMin: 10,
    forwardedAmountMatch: 1,
    receiverOnwardReach7d: 2,
  };
  const marks = [
    { hours: 0, threshold: 0.0016, role: 'ADVISORY' as const },
    { hours: 24, threshold: 0.3, role: 'FLAG' as const },
    { hours: 168, threshold: 0.9, role: 'FLAG' as const },
  ];

  /** Splits on `as_of_hours` (index 20): 24 and below -> 0.5 log-odds, above -> 3. So 24 h < 168 h. */
  function v3Model(): TreeModel {
    return TreeModel.fromDump({
      objective: 'binary sigmoid:1',
      average_output: false,
      num_class: 1,
      num_tree_per_iteration: 1,
      max_feature_idx: HOURS - 1,
      feature_names: NAMES,
      tree_info: [{ tree_structure: split(20, 24, leaf(-1, 50), leaf(3, 50)) }],
      meta: {
        modelId: 'lgbm-v3-test',
        featureNames: NAMES,
        featureVersion: 3,
        marks: [0, 24, 168],
        thresholds: { '0': 0.0016, '24': 0.3, '168': 0.9 },
      },
    });
  }

  function scorerFor(ruleSet: Partial<RuleSet>, model: TreeModel | undefined) {
    const ruleSets = { current: () => Promise.resolve(ruleSet as RuleSet) } as RuleSetRepository;
    const models = { get: () => model } as unknown as MlModelRegistry;
    return new MlDelayedShadowScorer(ruleSets, models);
  }
  const v6 = { version: 6, model: { modelId: 'lgbm-v3-test', marks } };
  const at = (markHours: 24 | 168) => ({
    transferId: 'T',
    asOfMs: 1,
    historical: SAMPLE_HIST,
    graph: GRAPH,
    markHours,
  });

  it('TC-M9-30 scores each mark with its own threshold and as_of_hours, and every mark may flag', async () => {
    const scorer = scorerFor(v6, v3Model());
    const day = (await scorer.scoreDelayed(at(24)))!;
    const week = (await scorer.scoreDelayed(at(168)))!;
    expect(day).toMatchObject({
      modelId: 'lgbm-v3-test',
      threshold: 0.3,
      live: true,
      markHours: 24,
      flagSource: 'DELAYED_ML_V3',
    });
    expect(week).toMatchObject({
      threshold: 0.9,
      live: true,
      markHours: 168,
      flagSource: 'DELAYED_ML_V3',
    });
    // as_of_hours reaches the model: the tree splits on it, so the two marks differ.
    expect(day.probability).toBeCloseTo(1 / (1 + Math.exp(1)), 12);
    expect(week.probability).toBeCloseTo(1 / (1 + Math.exp(-3)), 12);
    expect(day.wouldFlag).toBe(false); // 0.269 < 0.3
    expect(week.wouldFlag).toBe(true);
    expect(week.topFeatures.map(f => f.feature)).toContain('as_of_hours');
  });

  it('TC-M9-31 the nominal hours are what the model sees, not the (possibly compressed) clock', async () => {
    const scorer = scorerFor(v6, v3Model());
    const result = await scorer.scoreDelayed({ ...at(168), asOfMs: 3 * 60_000 });
    expect(result!.probability).toBeCloseTo(1 / (1 + Math.exp(-3)), 12);
  });

  it('TC-M9-32 the marks to score are 24 and 168 under a model block, 24 under delayedMl, none otherwise', async () => {
    expect(await scorerFor(v6, v3Model()).activeMarks()).toEqual([24, 168]);
    const v5 = {
      version: 5,
      delayedMl: { modelId: 'lgbm-v2-20261203', threshold: 0.1, live: true },
    };
    expect(await scorerFor(v5, makeV2Model()).activeMarks()).toEqual([24]);
    expect(await scorerFor({ version: 1 }, undefined).activeMarks()).toEqual([]);
  });

  it('TC-M9-33 a mark the rule set does not have, or no model, answers null; a missing or wrong model throws', async () => {
    const odd = { version: 6, model: { modelId: 'lgbm-v3-test', marks: marks.slice(0, 2) } };
    expect(await scorerFor(odd, v3Model()).scoreDelayed(at(168))).toBeNull();
    expect(await scorerFor({ version: 1 }, undefined).scoreDelayed(at(24))).toBeNull();
    await expect(scorerFor(v6, undefined).scoreDelayed(at(24))).rejects.toThrow('not loaded');
    await expect(scorerFor(v6, makeV2Model()).scoreDelayed(at(24))).rejects.toThrow(
      'featureVersion 2, expected 3',
    );
  });

  it('TC-M9-34 under delayedMl (versions 4 and 5) only the 24-hour mark is scored, as before', async () => {
    const v5 = {
      version: 5,
      delayedMl: { modelId: 'lgbm-v2-20261203', threshold: 0.1, live: true },
    };
    const scorer = scorerFor(v5, makeV2Model());
    expect(await scorer.scoreDelayed(at(168))).toBeNull();
    expect(await scorer.scoreDelayed(at(24))).toMatchObject({
      markHours: 24,
      flagSource: 'DELAYED_ML_V2',
    });
  });
});
