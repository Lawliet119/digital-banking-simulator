import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon, type IconName } from '../../components/Icon';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import {
  activeFilterCount,
  EMPTY_FRAUD_FILTER,
  MAX_Q_LENGTH,
  toFraudQuery,
  type FlagSourceFilter,
  type FraudFilterForm,
  type FraudFilterQuery,
} from '../../lib/fraud-filters';
import { formatVnd } from '../../lib/money';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import {
  FLAG_SOURCE,
  FLAG_SOURCE_TONE,
  REVIEW_STATUS,
  REVIEW_TONE,
  RISK_LEVEL,
  RISK_TONE,
} from './labels';

type Level = 'MEDIUM' | 'HIGH' | '';
type Review = 'OPEN' | 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE' | '';

const LEVELS: [Level, string][] = [
  ['', 'Tất cả mức'],
  ['HIGH', RISK_LEVEL.HIGH],
  ['MEDIUM', RISK_LEVEL.MEDIUM],
];

const REVIEWS: [Review, string][] = [
  ['OPEN', REVIEW_STATUS.OPEN],
  ['CONFIRMED_FRAUD', REVIEW_STATUS.CONFIRMED_FRAUD],
  ['FALSE_POSITIVE', REVIEW_STATUS.FALSE_POSITIVE],
  ['', 'Tất cả'],
];

const SOURCES: [FlagSourceFilter, string][] = [
  ['', 'Tất cả nguồn'],
  ['MODEL', FLAG_SOURCE.MODEL],
  ['RULES', FLAG_SOURCE.RULES],
  ['DELAYED_ML_V2', FLAG_SOURCE.DELAYED_ML_V2],
  ['DELAYED_ML_V3', FLAG_SOURCE.DELAYED_ML_V3],
];

const COUNTS: [keyof Schemas['FraudSummaryDto'], string, string, IconName][] = [
  ['open', REVIEW_STATUS.OPEN, 'warn', 'flag'],
  ['confirmedFraud', REVIEW_STATUS.CONFIRMED_FRAUD, 'out', 'lock'],
  ['falsePositive', REVIEW_STATUS.FALSE_POSITIVE, 'in', 'check'],
];

/** The boxes at load: empty, or the graph alert of the link that opened the page. */
function initialForm(graphAlert: string | null): FraudFilterForm {
  return graphAlert ? { ...EMPTY_FRAUD_FILTER, graphAlert } : EMPTY_FRAUD_FILTER;
}

/** `/operator/fraud-flags`: counts per review state, then flags newest first, every 10 seconds. */
export function FraudFlagsPage() {
  const api = useApi();
  const [level, setLevel] = useState<Level>('');
  const [review, setReview] = useState<Review>('OPEN');
  // What the boxes hold, and what was applied with "Lọc": the list follows only the second.
  // `?graph_alert=2` (from the graph screen) opens the queue already filtered on that ring.
  const [searchParams] = useSearchParams();
  const [form, setForm] = useState<FraudFilterForm>(() =>
    initialForm(searchParams.get('graph_alert')),
  );
  const [applied, setApplied] = useState<FraudFilterQuery>(() => {
    const result = toFraudQuery(initialForm(searchParams.get('graph_alert')));
    return result.ok ? result.query : {};
  });
  const [filterError, setFilterError] = useState<string | undefined>();
  const change = (patch: Partial<FraudFilterForm>) =>
    setForm(current => ({ ...current, ...patch }));

  function applyFilter(event: FormEvent) {
    event.preventDefault();
    const result = toFraudQuery(form);
    if (!result.ok) return setFilterError(result.error);
    setFilterError(undefined);
    setApplied(result.query);
  }

  function clearFilter() {
    setForm(EMPTY_FRAUD_FILTER);
    setApplied({});
    setFilterError(undefined);
  }
  const summary = useQuery({
    queryKey: ['operator', 'fraud-summary'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () => call(api.GET('/v1/operator/fraud-flags/summary')),
  });
  const graphSummary = useQuery({
    queryKey: ['operator', 'graph-alerts', 'open-count'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () =>
      call(
        api.GET('/v1/operator/graph-alerts', {
          params: { query: { status: 'OPEN', limit: 1 } },
        }),
      ),
  });
  const flags = useInfiniteQuery({
    queryKey: ['operator', 'fraud-flags', level, review, applied],
    refetchInterval: POLL_INTERVAL_MS,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: { nextCursor: string | null }) => last.nextCursor ?? undefined,
    queryFn: ({ pageParam }): Promise<Schemas['FraudListDto']> =>
      call(
        api.GET('/v1/operator/fraud-flags', {
          params: {
            query: {
              limit: 20,
              ...applied,
              ...(level ? { level } : {}),
              ...(review ? { review_status: review } : {}),
              ...(pageParam ? { cursor: pageParam } : {}),
            },
          },
        }),
      ),
  });
  const items = flags.data?.pages.flatMap(page => page.items) ?? [];

  return (
    <>
      <PageHead title="Cờ gian lận" />
      <ErrorBanner error={summary.error} />
      <div className="grid tight">
        {COUNTS.map(([key, label, tone, icon]) => (
          <section key={key} className="card row nowrap">
            <span className={`tile ${tone}`}>
              <Icon name={icon} />
            </span>
            <div>
              <div className="eyebrow">{label}</div>
              <div className="big" data-testid={`count-${key}`}>
                {summary.data?.[key] ?? '—'}
              </div>
            </div>
          </section>
        ))}
        <Link to="/operator/graph-alerts" className="card row nowrap" style={{ color: 'inherit' }}>
          <span className="tile info">
            <Icon name="network" />
          </span>
          <div>
            <div className="eyebrow">Cảnh báo rửa tiền đang mở</div>
            <div className="big" data-testid="count-graph-open">
              {graphSummary.data?.counts.open ?? '—'}
            </div>
          </div>
        </Link>
      </div>
      <section className="panel">
        <div className="row between">
          <div className="row" role="group" aria-label="Lọc theo mức rủi ro">
            {LEVELS.map(([value, label]) => (
              <button
                key={label}
                type="button"
                className="chip"
                aria-pressed={level === value}
                onClick={() => setLevel(value)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="row" role="group" aria-label="Lọc theo trạng thái review">
            {REVIEWS.map(([value, label]) => (
              <button
                key={label}
                type="button"
                className="chip"
                aria-pressed={review === value}
                onClick={() => setReview(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <form className="row bottom" onSubmit={applyFilter} data-testid="flag-filter">
          <label className="field">
            <span className="label">Từ ngày</span>
            <input type="date" value={form.from} onChange={e => change({ from: e.target.value })} />
          </label>
          <label className="field">
            <span className="label">Đến ngày</span>
            <input type="date" value={form.to} onChange={e => change({ to: e.target.value })} />
          </label>
          <label className="field" style={{ minWidth: '11rem' }}>
            <span className="label">Nguồn</span>
            <select
              value={form.source}
              onChange={e => change({ source: e.target.value as FlagSourceFilter })}
            >
              {SOURCES.map(([value, label]) => (
                <option key={label} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">Từ số tiền</span>
            <input
              inputMode="numeric"
              autoComplete="off"
              value={form.minAmount}
              onChange={e => change({ minAmount: e.target.value })}
            />
          </label>
          <label className="field">
            <span className="label">Đến số tiền</span>
            <input
              inputMode="numeric"
              autoComplete="off"
              value={form.maxAmount}
              onChange={e => change({ maxAmount: e.target.value })}
            />
          </label>
          <label className="field">
            <span className="label">Tài khoản hoặc tên</span>
            <input
              maxLength={MAX_Q_LENGTH}
              autoComplete="off"
              value={form.q}
              onChange={e => change({ q: e.target.value })}
            />
          </label>
          <label className="field" style={{ maxWidth: '8rem' }}>
            <span className="label">Mã đồ thị</span>
            <input
              inputMode="numeric"
              autoComplete="off"
              maxLength={20}
              value={form.graphAlert}
              onChange={e => change({ graphAlert: e.target.value })}
            />
          </label>
          <button type="submit" className="secondary">
            Lọc
          </button>
          {activeFilterCount(applied) > 0 && (
            <button type="button" className="secondary" onClick={clearFilter}>
              Xóa lọc
            </button>
          )}
        </form>
        {filterError && (
          <p role="alert" className="error">
            {filterError}
          </p>
        )}
        <ErrorBanner error={flags.error} />
        {flags.isSuccess && items.length === 0 && <p className="empty">Không có cờ nào.</p>}
        {items.length > 0 && (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Thời điểm</th>
                  <th>Giao dịch</th>
                  <th>Từ → Đến</th>
                  <th className="num">Số tiền</th>
                  <th>Điểm</th>
                  <th>Mức</th>
                  <th>Nguồn</th>
                  <th>Review</th>
                </tr>
              </thead>
              <tbody>
                {items.map(flag => (
                  <tr key={flag.transferId} data-testid="flag-row">
                    <td>{formatDateTime(flag.createdAt)}</td>
                    <td>
                      <Link to={`/operator/fraud-flags/${flag.transferId}`} className="mono">
                        {flag.transferId.slice(0, 8)}…
                      </Link>
                    </td>
                    <td>
                      {flag.fromOwnerName ?? '—'} → {flag.toOwnerName ?? '—'}
                    </td>
                    <td className="num">{formatVnd(flag.amount)}</td>
                    <td>
                      <b>{flag.score}</b>
                    </td>
                    <td>
                      <Tag tone={RISK_TONE[flag.riskLevel]}>{RISK_LEVEL[flag.riskLevel]}</Tag>
                    </td>
                    <td>
                      <Tag tone={FLAG_SOURCE_TONE[flag.source]} data-testid="flag-source">
                        {FLAG_SOURCE[flag.source]}
                      </Tag>
                    </td>
                    <td>
                      <Tag tone={REVIEW_TONE[flag.reviewStatus]}>
                        {REVIEW_STATUS[flag.reviewStatus]}
                      </Tag>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {flags.hasNextPage && (
          <button
            type="button"
            className="secondary"
            disabled={flags.isFetchingNextPage}
            onClick={() => void flags.fetchNextPage()}
          >
            Xem thêm
          </button>
        )}
      </section>
    </>
  );
}
