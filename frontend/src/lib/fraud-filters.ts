import { vietnamDayStart } from './dates';
import { parseVndInput } from './money';

export type FlagSourceFilter = 'MODEL' | 'RULES' | 'DELAYED_ML_V2' | 'DELAYED_ML_V3' | '';

/** What the filter boxes hold: text, exactly as typed. */
export interface FraudFilterForm {
  from: string;
  to: string;
  source: FlagSourceFilter;
  minAmount: string;
  maxAmount: string;
  q: string;
  /** A graph alert number, as on the graph screen (`2` or `#2`). */
  graphAlert: string;
}

/** The filters as the API takes them; a key is there only when its box was filled. */
export interface FraudFilterQuery {
  from?: string;
  to?: string;
  source?: Exclude<FlagSourceFilter, ''>;
  min_amount?: string;
  max_amount?: string;
  q?: string;
  graph_alert?: string;
}

export const EMPTY_FRAUD_FILTER: FraudFilterForm = {
  from: '',
  to: '',
  source: '',
  minAmount: '',
  maxAmount: '',
  q: '',
  graphAlert: '',
};

export const MAX_Q_LENGTH = 100;

/**
 * The boxes of the flag queue → the query of `GET /v1/operator/fraud-flags`, or the one message to
 * show. Days are sent as the `YYYY-MM-DD` the person picked (the server reads them as Vietnam days),
 * amounts as whole đồng (`1.500.000` → `1500000`), and a term of digits has its spaces taken out so
 * a number copied in groups of four still finds the account.
 */
export function toFraudQuery(
  form: FraudFilterForm,
): { ok: true; query: FraudFilterQuery } | { ok: false; error: string } {
  const query: FraudFilterQuery = {};
  if (form.from) {
    if (!vietnamDayStart(form.from)) return { ok: false, error: 'Ngày không hợp lệ.' };
    query.from = form.from;
  }
  if (form.to) {
    if (!vietnamDayStart(form.to)) return { ok: false, error: 'Ngày không hợp lệ.' };
    query.to = form.to;
  }
  if (query.from && query.to && query.from > query.to)
    return { ok: false, error: '"Từ ngày" phải trước hoặc cùng "Đến ngày".' };
  if (form.source) query.source = form.source;
  if (form.minAmount.trim()) {
    const amount = parseVndInput(form.minAmount);
    if (amount === null) return { ok: false, error: 'Số tiền không hợp lệ.' };
    query.min_amount = amount;
  }
  if (form.maxAmount.trim()) {
    const amount = parseVndInput(form.maxAmount);
    if (amount === null) return { ok: false, error: 'Số tiền không hợp lệ.' };
    query.max_amount = amount;
  }
  if (
    query.min_amount !== undefined &&
    query.max_amount !== undefined &&
    BigInt(query.min_amount) > BigInt(query.max_amount)
  )
    return { ok: false, error: '"Từ số tiền" không được lớn hơn "Đến số tiền".' };
  const term = form.q.normalize('NFC').trim();
  if ([...term].length > MAX_Q_LENGTH) return { ok: false, error: 'Từ khóa quá dài.' };
  if (term) query.q = /^[0-9 ]+$/.test(term) ? term.replace(/ /g, '') : term;
  const alert = form.graphAlert.trim().replace(/^#/, '');
  if (alert) {
    if (!/^[1-9]\d{0,17}$/.test(alert)) return { ok: false, error: 'Mã đồ thị không hợp lệ.' };
    query.graph_alert = alert;
  }
  return { ok: true, query };
}

/** How many filter boxes are in use, for the button that clears them. */
export function activeFilterCount(query: FraudFilterQuery): number {
  return Object.keys(query).length;
}
