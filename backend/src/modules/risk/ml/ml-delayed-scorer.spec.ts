import type { RuleSet } from '../config/rule-set';
import type { RuleSetRepository } from '../config/rule-set.repository';
import type { MlFeatures } from './ml-features';
import { MlDelayedShadowScorer } from './ml-delayed-scorer';
import { MlModelRegistry } from './ml-model-registry';
import { toScore } from './model-score';
import { ruleColumnsFromSnapshot } from './one-score';
import type { TreeModel } from './tree-model';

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

describe('MlDelayedShadowScorer under the one score (marks 24 and 168, ML M10)', () => {
  const registry = MlModelRegistry.load();
  const model = registry.get('lgbm-v5-20261205-s20261206') as TreeModel;
  const open = model.meta.threshold;
  const high = model.meta.highThreshold as number;
  const config = {
    modelId: model.meta.modelId,
    highThreshold: high,
    marks: [0, 24, 168].map(hours => ({ hours, threshold: open, role: 'FLAG' as const })),
  };
  const oneScoreSet = { version: 7, model: config } as unknown as RuleSet;
  const scorerOf = (set: RuleSet) =>
    new MlDelayedShadowScorer(
      { current: () => Promise.resolve(set) } as unknown as RuleSetRepository,
      registry,
    );
  const rule = {
    tx_count_10m: 1,
    new_recipients_1h: 1,
    amount_to_median_30d: null,
    account_age_hours: 3,
    amount_to_balance: 0.95,
    seconds_since_reverse: null,
    reciprocal_transfers_30d: 0,
  };
  const graph = {
    inGraph: true,
    cycleLength: 4,
    parallelMuleCount: 3,
    dwellTimeMin: 2,
    forwardedAmountMatch: 1 as const,
    receiverOnwardReach7d: 5,
  };
  const input = (markHours: 24 | 168, ruleRaw: unknown = rule) => ({
    transferId: '00000000-0000-4000-8000-000000000010',
    asOfMs: 86_400_000 * (markHours === 24 ? 1 : 7),
    historical: SAMPLE_HIST,
    graph,
    markHours,
    rule: ruleRaw,
  });

  it('TC-M10-50 scores at both later marks, every one a FLAG with the source MODEL and its own score', async () => {
    for (const hours of [24, 168] as const) {
      const result = await scorerOf(oneScoreSet).scoreDelayed(input(hours));
      expect(result).toMatchObject({
        modelId: model.meta.modelId,
        threshold: open,
        flagSource: 'MODEL',
        markHours: hours,
        live: true,
      });
      expect(Number.isInteger(result?.score)).toBe(true);
      expect(result?.wouldFlag).toBe((result?.score as number) >= 50);
      expect(result?.topFeatures).toHaveLength(3);
    }
    expect(await scorerOf(oneScoreSet).activeMarks()).toEqual([24, 168]);
  });

  it('TC-M10-51 the score of a mark is the one of the probability of that mark, with its own as_of_hours', async () => {
    const a = await scorerOf(oneScoreSet).scoreDelayed(input(24));
    const b = await scorerOf(oneScoreSet).scoreDelayed(input(168));
    expect(a?.probability).not.toBe(b?.probability);
    for (const r of [a, b]) {
      expect(r?.score).toBe(toScore(r?.probability as number, { open, high }));
    }
  });

  it('TC-M10-52 a decision without the seven raw columns is an error, never scored with invented numbers', async () => {
    const scorer = scorerOf(oneScoreSet);
    await expect(scorer.scoreDelayed(input(24, null))).rejects.toThrow(/One-score/);
    await expect(
      scorer.scoreDelayed(input(24, { ...rule, tx_count_10m: undefined })),
    ).rejects.toThrow(/One-score/);
  });

  it('TC-M10-53 null in the snapshot is read back as NaN, which the model accepts only in its three columns', async () => {
    expect(ruleColumnsFromSnapshot(rule).amount_to_median_30d).toBeNaN();
    expect(ruleColumnsFromSnapshot(rule).seconds_since_reverse).toBeNaN();
    await expect(
      scorerOf(oneScoreSet).scoreDelayed(input(24, { ...rule, tx_count_10m: null })),
    ).rejects.toThrow(/One-score/);
  });

  it('TC-M10-54 a mark the rule set does not have answers null', async () => {
    const without = {
      version: 7,
      model: { ...config, marks: config.marks.filter(mark => mark.hours !== 168) },
    } as unknown as RuleSet;
    expect(await scorerOf(without).scoreDelayed(input(168))).toBeNull();
  });
});
