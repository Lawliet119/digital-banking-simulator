import { ML_FEATURE_NAMES, type MlFeatureName } from './ml-features';
import type { TreeModel } from './tree-model';

/** Vietnamese label of every ML feature, for the person who reviews a flag. One entry per `ML_FEATURE_NAMES`. */
export const ML_FEATURE_LABELS: Readonly<Record<MlFeatureName, string>> = {
  amount_received: 'Số tiền chuyển',
  amount_log: 'Độ lớn của số tiền (logarit)',
  time_of_day_risk: 'Khung giờ giao dịch (đêm khuya)',
  time_delta_seconds: 'Thời gian kể từ lệnh trước của người gửi',
  velocity_count_1m: 'Số lệnh của người gửi trong 1 phút',
  velocity_count_1h: 'Số lệnh của người gửi trong 1 giờ',
  velocity_sum_amount_1h: 'Tổng tiền người gửi chuyển trong 1 giờ',
  velocity_spike_ratio: 'Tỉ lệ lệnh này so với tổng tiền chuyển trong 1 giờ',
  amount_diff: 'Chênh lệch so với số tiền lệnh trước',
  amount_diff_ratio: 'Tỉ lệ chênh lệch so với số tiền lệnh trước',
  unique_recipients_1h: 'Số người nhận khác nhau trong 1 giờ',
  unique_recipients_24h: 'Số người nhận khác nhau trong 24 giờ',
  unique_senders_to_account_24h: 'Số người gửi khác nhau vào tài khoản nhận trong 24 giờ',
  is_first_time_interaction: 'Lần đầu người gửi chuyển cho người nhận này',
  in_out_ratio: 'Tỉ lệ tiền vào so với tiền ra của người gửi trong 24 giờ',
};

/** One feature's share of a model score; `contribution` is in log-odds, positive pushes toward a flag. */
export interface TopFeature {
  readonly feature: MlFeatureName;
  readonly label: string;
  readonly contribution: number;
}

/**
 * The `count` features that moved the score most (largest absolute contribution along the decision
 * paths), most influential first. Ties keep the order of `ML_FEATURE_NAMES`, so the result is the same on
 * every run.
 */
export function topFeatures(
  model: TreeModel,
  vector: ArrayLike<number>,
  count = 3,
): readonly TopFeature[] {
  const { values } = model.contributions(vector);
  return ML_FEATURE_NAMES.map((feature, index) => ({
    feature,
    label: ML_FEATURE_LABELS[feature],
    contribution: values[index],
  }))
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, count);
}
