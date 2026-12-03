import type { Tone } from '../components/ui';

const TWO_DECIMALS = new Intl.NumberFormat('vi-VN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** Formats a ratio in [0, 1] as a Vietnamese percentage (e.g. `0.9983` → `99,83%`). */
export function formatPercent(ratio: number): string {
  return `${TWO_DECIMALS.format(ratio * 100)}%`;
}

/** Formats flags per 1,000 transfers (e.g. `21.3855` → `21,39 / 1.000`). */
export function formatFlagsPer1000(rate: number): string {
  return `${TWO_DECIMALS.format(rate)} / 1.000`;
}

/** Formats file byte size into KB or MB for the model catalog card. */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${TWO_DECIMALS.format(bytes / (1024 * 1024))} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export const HOLDOUT_DECISION_LABEL: Record<'ACCEPTED' | 'NO_GO' | 'PENDING', string> = {
  ACCEPTED: 'Đạt cổng',
  NO_GO: 'NO-GO (giữ chạy bóng)',
  PENDING: 'Chưa đánh giá',
};

export const HOLDOUT_DECISION_TONE: Record<'ACCEPTED' | 'NO_GO' | 'PENDING', Tone> = {
  ACCEPTED: 'ok',
  NO_GO: 'warn',
  PENDING: 'info',
};

export type GraphPattern = 'LAYERING_CYCLE' | 'SMURF_GATHER' | 'PASS_THROUGH';
export type GraphAlertStatus = 'OPEN' | 'REVIEWED' | 'DISMISSED';

export const GRAPH_PATTERN_LABEL: Record<GraphPattern, string> = {
  LAYERING_CYCLE: 'Vòng chuyển tiền',
  SMURF_GATHER: 'Gom tiền trung gian',
  PASS_THROUGH: 'Chuyển tiếp nhanh',
};

export const GRAPH_PATTERN_TONE: Record<GraphPattern, Tone> = {
  LAYERING_CYCLE: 'bad',
  SMURF_GATHER: 'warn',
  PASS_THROUGH: 'info',
};

export const GRAPH_ALERT_STATUS_LABEL: Record<GraphAlertStatus, string> = {
  OPEN: 'Chưa xem',
  REVIEWED: 'Đã xem xét',
  DISMISSED: 'Đã bỏ qua',
};

export const GRAPH_ALERT_STATUS_TONE: Record<GraphAlertStatus, Tone> = {
  OPEN: 'warn',
  REVIEWED: 'ok',
  DISMISSED: 'info',
};
