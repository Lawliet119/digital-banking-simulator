import type { Tone } from '../../components/ui';

export const RISK_LEVEL: Record<'MEDIUM' | 'HIGH', string> = {
  MEDIUM: 'Trung bình',
  HIGH: 'Cao',
};

export const RISK_TONE: Record<'MEDIUM' | 'HIGH', Tone> = { MEDIUM: 'warn', HIGH: 'bad' };

export const REVIEW_STATUS: Record<'OPEN' | 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE', string> = {
  OPEN: 'Chưa review',
  CONFIRMED_FRAUD: 'Gian lận thật',
  FALSE_POSITIVE: 'Báo nhầm',
};

export const REVIEW_TONE: Record<'OPEN' | 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE', Tone> = {
  OPEN: 'warn',
  CONFIRMED_FRAUD: 'bad',
  FALSE_POSITIVE: 'ok',
};

/** BL-467: how a closed flag was closed. A review from the flag page needs no label. */
export const CLOSED_BY: Record<'ACCOUNT_LOCK' | 'RING_DISMISS', string> = {
  ACCOUNT_LOCK: 'Theo khóa tài khoản',
  RING_DISMISS: 'Theo bỏ qua đường dây',
};

export const AUDIT_OUTCOME: Record<'SUCCESS' | 'REJECTED' | 'DENIED', string> = {
  SUCCESS: 'Thành công',
  REJECTED: 'Bị từ chối',
  DENIED: 'Không có quyền',
};

export const AUDIT_TONE: Record<'SUCCESS' | 'REJECTED' | 'DENIED', Tone> = {
  SUCCESS: 'ok',
  REJECTED: 'warn',
  DENIED: 'bad',
};

/** Short names of the six rules of `docs/components/risk`. */
export const RULE_NAME: Record<'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6', string> = {
  R1: 'Quá nhiều lệnh trong thời gian ngắn',
  R2: 'Số tiền bất thường so với thói quen',
  R3: 'Tài khoản mới chuyển số tiền lớn',
  R4: 'Chuyển đi rồi chuyển ngược lại',
  R5: 'Nhiều người nhận mới trong thời gian ngắn',
  R6: 'Chuyển gần hết số dư',
};

export type FlagSource = 'MODEL' | 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3';

/** Where a flag came from: the one score (rule set 7), or one of the older sources kept as history. */
export const FLAG_SOURCE: Record<FlagSource, string> = {
  MODEL: 'Model',
  RULES: 'Cờ tức thì (luật, t=0)',
  DELAYED_ML_V2: 'Cờ ML sau giao dịch (t+24h)',
  DELAYED_ML_V3: 'Cờ ML theo mốc (1 ngày hoặc 7 ngày)',
};

export const FLAG_SOURCE_TONE: Record<FlagSource, Tone> = {
  MODEL: 'warn',
  RULES: 'warn',
  DELAYED_ML_V2: 'info',
  DELAYED_ML_V3: 'info',
};

/** The marks of the three-mark model, as the operator reads them. */
export const MARK_LABEL: Record<0 | 24 | 168, string> = { 0: 't=0', 24: '1 ngày', 168: '7 ngày' };

export type MarkState = 'DONE' | 'PENDING' | 'CLOSED' | 'MISSING';

/** A mark with no result: still to come, the dossier closed before it, or the score is not there. */
export const MARK_STATE: Record<Exclude<MarkState, 'DONE'>, string> = {
  PENDING: 'Chưa đến mốc',
  CLOSED: 'Hồ sơ đã đóng',
  MISSING: 'Chưa có điểm',
};

export type CaseState = 'OPEN' | 'CLOSED_REVIEWED' | 'CLOSED_AFTER_7_DAYS';

/** The dossier of the three-mark model: open until the flag is reviewed or the 7-day mark is scored. */
export const CASE_STATE: Record<CaseState, string> = {
  OPEN: 'Hồ sơ đang theo dõi',
  CLOSED_REVIEWED: 'Hồ sơ đã đóng · đã review',
  CLOSED_AFTER_7_DAYS: 'Hồ sơ đã đóng · sau 7 ngày',
};

export const CASE_STATE_TONE: Record<CaseState, Tone> = {
  OPEN: 'warn',
  CLOSED_REVIEWED: 'ok',
  CLOSED_AFTER_7_DAYS: 'info',
};

export type DelayedOutcome = 'SHADOW' | 'NONE' | 'OPENED' | 'CONFIRMED';

/** What the 24-hour model result led to. */
export const DELAYED_OUTCOME: Record<DelayedOutcome, string> = {
  SHADOW: 'Chỉ ghi nhận',
  NONE: 'Dưới ngưỡng',
  OPENED: 'Mở cờ mới',
  CONFIRMED: 'Xác nhận cờ',
};

export const DELAYED_OUTCOME_TONE: Record<DelayedOutcome, Tone> = {
  SHADOW: 'info',
  NONE: 'ok',
  OPENED: 'warn',
  CONFIRMED: 'bad',
};
