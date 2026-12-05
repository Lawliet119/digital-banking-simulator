import type {
  MlFeatureName,
  MlGraphFeatureName,
  MlV2FeatureName,
  MlV3FeatureName,
  MlV5FeatureName,
} from './ml-features';
import type { TreeModel } from './tree-model';

/** Vietnamese label of every ML v1 feature, for the person who reviews a flag. One entry per `ML_FEATURE_NAMES`. */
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

/** Vietnamese labels for the 5 graph features added in ML M7 (plan §4.2). */
export const ML_GRAPH_FEATURE_LABELS: Readonly<Record<MlGraphFeatureName, string>> = {
  cycle_length: 'Độ dài chu trình dòng tiền quay lại người gửi',
  parallel_mule_count: 'Số tài khoản trung gian gom tiền song song',
  dwell_time_min: 'Thời gian tiền lưu tại tài khoản nhận (phút)',
  forwarded_amount_match: 'Tài khoản nhận chuyển tiếp số tiền tương đương (±1%)',
  receiver_onward_reach_7d: 'Số tài khoản đích tiếp theo từ người nhận trong 7 ngày',
};

/** Combined Vietnamese labels for all 20 v2 features (15 historical + 5 graph). */
export const ML_V2_FEATURE_LABELS: Readonly<Record<MlV2FeatureName, string>> = {
  ...ML_FEATURE_LABELS,
  ...ML_GRAPH_FEATURE_LABELS,
};

/** All 21 labels of the three-mark model (ML M9). */
export const ML_V3_FEATURE_LABELS: Readonly<Record<MlV3FeatureName, string>> = {
  ...ML_V2_FEATURE_LABELS,
  as_of_hours: 'Số giờ kể từ giao dịch tại lúc chấm',
};

/** Vietnamese labels of the 7 raw columns the six rules left to the one-score model (ML M10), no threshold in any. */
export const ML_RULE_FEATURE_LABELS = {
  tx_count_10m: 'Số lệnh của người gửi trong 10 phút',
  new_recipients_1h: 'Số người nhận mới của người gửi trong 1 giờ',
  amount_to_median_30d: 'Số tiền so với mức trung vị 30 ngày của người gửi',
  account_age_hours: 'Tuổi tài khoản người gửi (giờ)',
  amount_to_balance: 'Tỉ lệ số tiền so với số dư trước khi chuyển',
  seconds_since_reverse: 'Số giây kể từ lần người nhận chuyển ngược cho người gửi',
  reciprocal_transfers_30d: 'Số lần người nhận đã chuyển ngược cho người gửi trong 30 ngày',
} as const;

/** All 28 labels of the one-score model (ML M10). */
export const ML_V5_FEATURE_LABELS: Readonly<Record<MlV5FeatureName, string>> = {
  ...ML_V3_FEATURE_LABELS,
  ...ML_RULE_FEATURE_LABELS,
};

/** One feature's share of a model score; `contribution` is in log-odds, positive pushes toward a flag. */
export interface TopFeature {
  readonly feature: MlV5FeatureName;
  readonly label: string;
  readonly contribution: number;
}

/**
 * The `count` features that moved the score most (largest absolute contribution along the decision
 * paths), most influential first. Ties keep the order of the model's `featureNames`, so the result
 * is the same on every run. Works for v1 (15), v2 (20) and v3 (21 features) models; a NaN column takes the branch the model sends it down.
 */
export function topFeatures(
  model: TreeModel,
  vector: ArrayLike<number>,
  count = 3,
): readonly TopFeature[] {
  const { values } = model.contributions(vector);
  return (model.meta.featureNames as readonly MlV5FeatureName[])
    .map((feature, index) => ({
      feature,
      label: ML_V5_FEATURE_LABELS[feature],
      contribution: values[index],
    }))
    .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
    .slice(0, count);
}
