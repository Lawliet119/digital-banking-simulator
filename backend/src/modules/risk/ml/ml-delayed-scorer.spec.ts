import type { RuleSet } from '../config/rule-set';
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
