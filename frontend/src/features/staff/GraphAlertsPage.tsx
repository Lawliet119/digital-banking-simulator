import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon, type IconName } from '../../components/Icon';
import { Pagination } from '../../components/Pagination';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatModelOutput } from '../../lib/ml-contribution';
import { clampPage, pageOfIndex, pageSlice } from '../../lib/pagination';
import {
  GRAPH_ALERT_STATUS_LABEL,
  GRAPH_ALERT_STATUS_TONE,
  GRAPH_PATTERN_LABEL,
  GRAPH_PATTERN_TONE,
  type GraphAlertStatus,
  type GraphPattern,
} from '../../lib/ml-models';
import { formatVnd } from '../../lib/money';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { FlowGraphCanvas } from './FlowGraphCanvas';
import {
  DELAYED_OUTCOME,
  DELAYED_OUTCOME_TONE,
  FLAG_SOURCE,
  FLAG_SOURCE_TONE,
  REVIEW_STATUS,
  REVIEW_TONE,
  RISK_LEVEL,
  RISK_TONE,
} from './labels';

type PatternFilter = GraphPattern | '';
type StatusFilter = GraphAlertStatus | '';
type ReviewDecision = 'REVIEWED' | 'DISMISSED';
type AlertItem = Schemas['GraphAlertItemDto'];

const PATTERNS: [PatternFilter, string][] = [
  ['', 'Tất cả mẫu'],
  ['LAYERING_CYCLE', GRAPH_PATTERN_LABEL.LAYERING_CYCLE],
  ['SMURF_GATHER', GRAPH_PATTERN_LABEL.SMURF_GATHER],
  ['PASS_THROUGH', GRAPH_PATTERN_LABEL.PASS_THROUGH],
];

const STATUSES: [StatusFilter, string][] = [
  ['OPEN', GRAPH_ALERT_STATUS_LABEL.OPEN],
  ['REVIEWED', GRAPH_ALERT_STATUS_LABEL.REVIEWED],
  ['DISMISSED', GRAPH_ALERT_STATUS_LABEL.DISMISSED],
  ['', 'Tất cả'],
];

const COUNTS: [keyof Schemas['GraphAlertCountsDto'], string, string, IconName][] = [
  ['open', GRAPH_ALERT_STATUS_LABEL.OPEN, 'warn', 'network'],
  ['reviewed', GRAPH_ALERT_STATUS_LABEL.REVIEWED, 'in', 'check'],
  ['dismissed', GRAPH_ALERT_STATUS_LABEL.DISMISSED, 'info', 'list'],
];

const DECISIONS: [ReviewDecision, string][] = [
  ['REVIEWED', 'Ghi nhận mẫu bất thường'],
  ['DISMISSED', 'Giao dịch bình thường'],
];

type Detail = Schemas['GraphAlertDetailDto'];
type DetailTab = 'graph' | 'edges' | 'flags' | 'delayed';

const DETAIL_TABS: [DetailTab, string][] = [
  ['graph', 'Sơ đồ'],
  ['edges', 'Chuỗi giao dịch'],
  ['flags', 'Cờ liên kết'],
  ['delayed', 'ML sau 24 giờ'],
];

const SOURCE_SHORT: Record<keyof typeof FLAG_SOURCE, string> = {
  RULES: 'Luật t=0',
  DELAYED_ML_V2: 'ML t+24h',
};

const STAT_LABEL: Record<DetailTab, string> = {
  graph: 'Tài khoản',
  edges: 'Giao dịch',
  flags: 'Cờ liên kết',
  delayed: 'Cờ ML mở mới',
};

/** Rows behind a tab; the graph tab has no count. */
function tabCount(data: Detail, tab: DetailTab): number | null {
  if (tab === 'edges') return data.edges.length;
  if (tab === 'flags') return data.linkedFlags.length;
  if (tab === 'delayed') return data.delayedScores.length;
  return null;
}

function tabStat(data: Detail, tab: DetailTab): number {
  if (tab === 'graph') return data.nodes.length;
  if (tab === 'delayed') return data.delayedScores.filter(s => s.flagOutcome === 'OPENED').length;
  return tabCount(data, tab) ?? 0;
}

/** One table of the detail, a page at a time, so the dossier keeps one height whatever its size. */
function TabTable<T>({
  rows,
  empty,
  head,
  row,
  page,
  size,
  onPage,
  onSize,
}: {
  rows: T[];
  empty: string;
  head: ReactNode;
  row: (item: T) => ReactNode;
  page: number;
  size: number;
  onPage: (page: number) => void;
  onSize: (size: number) => void;
}) {
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  const current = clampPage(page, rows.length, size);
  return (
    <>
      <div className="scroll">
        <table className="dossier-table compact">
          <thead>{head}</thead>
          <tbody>{pageSlice(rows, current, size).map(row)}</tbody>
        </table>
      </div>
      <Pagination page={current} size={size} total={rows.length} onPage={onPage} onSize={onSize} />
    </>
  );
}

/**
 * `/operator/graph-alerts`: staff view of Neo4j graph alerts (G4) with an interactive
 * directed-flow visualizer (`FlowGraphCanvas`), linked rule flags & delayed ML dossier,
 * and one-time append-only review.
 */
export function GraphAlertsPage() {
  const api = useApi();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialAlertId = searchParams.get('alertId');
  const [pattern, setPattern] = useState<PatternFilter>('');
  const [status, setStatus] = useState<StatusFilter>(initialAlertId ? '' : 'OPEN');
  const [selectedId, setSelectedId] = useState<string | null>(initialAlertId);
  const [decision, setDecision] = useState<ReviewDecision | ''>('');
  const [note, setNote] = useState('');
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(10);
  const detailRef = useRef<HTMLDivElement>(null);
  const scrollNext = useRef(false);
  const [flash, setFlash] = useState(false);
  const [tab, setTabState] = useState<DetailTab>('graph');
  const [tabPage, setTabPage] = useState(1);
  const [tabSize, setTabSize] = useState(10);

  function setTab(next: DetailTab) {
    setTabState(next);
    setTabPage(1);
  }

  function changeTabSize(next: number) {
    setTabSize(next);
    setTabPage(1);
  }

  const alerts = useQuery({
    queryKey: ['operator', 'graph-alerts', pattern, status],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () =>
      call(
        api.GET('/v1/operator/graph-alerts', {
          params: {
            query: {
              limit: 100,
              ...(pattern ? { pattern } : {}),
              ...(status ? { status } : {}),
            },
          },
        }),
      ),
  });

  const items = alerts.data?.items ?? [];
  const counts = alerts.data?.counts;
  const activeAlertId = selectedId ?? items[0]?.id ?? null;
  const shown = pageSlice(items, page, size);
  const activeIndex = items.findIndex(item => item.id === activeAlertId);

  const detail = useQuery({
    queryKey: ['operator', 'graph-alerts', 'detail', activeAlertId],
    enabled: activeAlertId !== null,
    queryFn: () =>
      call(
        api.GET('/v1/operator/graph-alerts/{alertId}', {
          params: { path: { alertId: activeAlertId ?? '' } },
        }),
      ),
  });

  const review = useMutation({
    mutationFn: ({ alertId, chosen }: { alertId: string; chosen: ReviewDecision }) =>
      call(
        api.POST('/v1/operator/graph-alerts/{alertId}/review', {
          params: { path: { alertId } },
          body: { status: chosen, ...(note.trim() ? { note: note.trim() } : {}) },
        }),
      ),
    onSuccess: () => {
      setDecision('');
      setNote('');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['operator', 'graph-alerts'] }),
  });

  const alreadyReviewed =
    review.error instanceof ApiProblem && review.error.errorCode === 'ALERT_ALREADY_REVIEWED';

  const selectedAlert: AlertItem | null =
    detail.data?.alert ?? items.find(i => i.id === activeAlertId) ?? null;

  function openAlert(item: AlertItem, scroll = true) {
    scrollNext.current = scroll;
    setSelectedId(item.id);
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      next.set('alertId', item.id);
      return next;
    });
    setDecision('');
    setNote('');
    setTab('graph');
    review.reset();
  }

  function step(by: -1 | 1) {
    const target = items[activeIndex + by];
    if (!target) return;
    setPage(pageOfIndex(activeIndex + by, size));
    openAlert(target);
  }

  function toList() {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function closeDetail() {
    setSelectedId(null);
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      next.delete('alertId');
      return next;
    });
  }

  function submitReview(event: FormEvent) {
    event.preventDefault();
    if (!selectedAlert || !decision) return;
    review.mutate({ alertId: selectedAlert.id, chosen: decision });
  }

  const detailId = selectedAlert?.id;
  useEffect(() => {
    if (!scrollNext.current || !detailId) return;
    scrollNext.current = false;
    detailRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setFlash(true);
    const timer = window.setTimeout(() => setFlash(false), 1300);
    return () => window.clearTimeout(timer);
  }, [detailId]);

  return (
    <>
      <PageHead title="Cảnh báo đồ thị">
        <Link to="/operator/fraud-flags" className="button secondary">
          Cờ gian lận
        </Link>
      </PageHead>

      <div className="grid tight">
        {COUNTS.map(([key, label, tone, icon]) => (
          <section key={key} className="card row nowrap">
            <span className={`tile ${tone}`}>
              <Icon name={icon} />
            </span>
            <div>
              <div className="eyebrow">{label}</div>
              <div className="big" data-testid={`graph-count-${key}`}>
                {counts?.[key] ?? '—'}
              </div>
            </div>
          </section>
        ))}
      </div>

      <section className="panel">
        <div className="row between">
          <div className="row" role="group" aria-label="Lọc theo mẫu đồ thị">
            {PATTERNS.map(([value, label]) => (
              <button
                key={label}
                type="button"
                className="chip"
                aria-pressed={pattern === value}
                onClick={() => {
                  setPattern(value);
                  setPage(1);
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="row" role="group" aria-label="Lọc theo trạng thái">
            {STATUSES.map(([value, label]) => (
              <button
                key={label}
                type="button"
                className="chip"
                aria-pressed={status === value}
                onClick={() => {
                  setStatus(value);
                  setPage(1);
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <ErrorBanner error={alerts.error} />
        {alerts.isSuccess && items.length === 0 && <p className="empty">Không có cảnh báo</p>}
        {items.length > 0 && (
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>Mã</th>
                  <th>Thời điểm</th>
                  <th>Mẫu</th>
                  <th>Điểm</th>
                  <th>Quy mô</th>
                  <th>Trạng thái</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.map(item => (
                  <tr
                    key={item.id}
                    data-testid="graph-alert-row"
                    className={activeAlertId === item.id ? 'row-selected' : undefined}
                  >
                    <td className="mono">#{item.id}</td>
                    <td>{formatDateTime(item.detectedAt)}</td>
                    <td>
                      <Tag tone={GRAPH_PATTERN_TONE[item.pattern]}>
                        {GRAPH_PATTERN_LABEL[item.pattern]}
                      </Tag>
                    </td>
                    <td>
                      <b>{item.score}</b>
                    </td>
                    <td>
                      {item.accounts.length} TK · {item.transferIds.length} GD
                    </td>
                    <td>
                      <Tag tone={GRAPH_ALERT_STATUS_TONE[item.status]}>
                        {GRAPH_ALERT_STATUS_LABEL[item.status]}
                      </Tag>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="chip"
                        aria-pressed={activeAlertId === item.id}
                        onClick={() => openAlert(item)}
                      >
                        {activeAlertId === item.id ? 'Đang xem' : 'Xem đồ thị'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          page={clampPage(page, items.length, size)}
          size={size}
          total={items.length}
          onPage={setPage}
          onSize={next => {
            setSize(next);
            setPage(1);
          }}
        />
      </section>

      {selectedAlert && (
        <div ref={detailRef} className="col" data-testid="graph-alert-detail">
          <div className="alert-bar">
            <button
              type="button"
              className="chip"
              disabled={activeIndex <= 0}
              onClick={() => step(-1)}
            >
              <Icon name="chevron-left" size={16} /> Cảnh báo trước
            </button>
            <button type="button" className="chip" onClick={toList}>
              Về danh sách
            </button>
            <button
              type="button"
              className="chip"
              disabled={activeIndex < 0 || activeIndex >= items.length - 1}
              onClick={() => step(1)}
            >
              Cảnh báo sau <Icon name="chevron-right" size={16} />
            </button>
          </div>
          <div className={`split wide${flash ? ' flash' : ''}`}>
            <section className="panel">
              <div className="row between">
                <div className="row">
                  <h2>Cảnh báo #{selectedAlert.id}</h2>
                  <Tag tone={GRAPH_PATTERN_TONE[selectedAlert.pattern]}>
                    {GRAPH_PATTERN_LABEL[selectedAlert.pattern]}
                  </Tag>
                  <Tag tone={GRAPH_ALERT_STATUS_TONE[selectedAlert.status]}>
                    {GRAPH_ALERT_STATUS_LABEL[selectedAlert.status]}
                  </Tag>
                </div>
                {selectedId !== null && (
                  <button type="button" className="chip" onClick={closeDetail}>
                    Đóng
                  </button>
                )}
              </div>

              <div className="row" role="tablist" aria-label="Nội dung cảnh báo">
                {DETAIL_TABS.map(([key, label]) => {
                  const count = detail.data ? tabCount(detail.data, key) : null;
                  return (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      className="chip"
                      aria-selected={tab === key}
                      aria-pressed={tab === key}
                      data-testid={`graph-tab-${key}`}
                      onClick={() => setTab(key)}
                    >
                      {label}
                      {count !== null && <span className="count">{count}</span>}
                    </button>
                  );
                })}
              </div>

              <ErrorBanner error={detail.error} />
              {detail.isPending && <p aria-busy="true">Đang dựng sơ đồ đồ thị…</p>}

              {detail.data && tab === 'graph' && (
                <FlowGraphCanvas
                  pattern={detail.data.alert.pattern}
                  nodes={detail.data.nodes}
                  edges={detail.data.edges}
                />
              )}

              {detail.data && tab === 'edges' && (
                <TabTable
                  rows={detail.data.edges}
                  empty="Không có giao dịch"
                  page={tabPage}
                  size={tabSize}
                  onPage={setTabPage}
                  onSize={changeTabSize}
                  head={
                    <tr>
                      <th>Bước</th>
                      <th>Thời điểm</th>
                      <th>Từ → Đến</th>
                      <th className="num">Số tiền</th>
                      <th>Cờ luật</th>
                    </tr>
                  }
                  row={edge => {
                    const nodes = detail.data.nodes;
                    const fromNode = nodes.find(n => n.accountId === edge.fromAccountId);
                    const toNode = nodes.find(n => n.accountId === edge.toAccountId);
                    return (
                      <tr key={edge.transferId}>
                        <td className="mono">#{edge.stepIndex}</td>
                        <td>{formatDateTime(edge.occurredAt)}</td>
                        <td>
                          {fromNode?.ownerName ?? edge.fromAccountId.slice(0, 8)} →{' '}
                          {toNode?.ownerName ?? edge.toAccountId.slice(0, 8)}
                        </td>
                        <td className="num">
                          <b>{formatVnd(edge.amount)}</b>
                        </td>
                        <td>
                          {edge.hasFraudFlag ? (
                            <Link to={`/operator/fraud-flags/${edge.transferId}`}>
                              <Tag tone={edge.riskLevel === 'HIGH' ? 'bad' : 'warn'}>
                                {edge.fraudScore}đ · Xem cờ
                              </Tag>
                            </Link>
                          ) : (
                            <span className="muted">Không bật luật</span>
                          )}
                        </td>
                      </tr>
                    );
                  }}
                />
              )}

              {detail.data && tab === 'flags' && (
                <TabTable
                  rows={detail.data.linkedFlags}
                  empty="Không có cờ"
                  page={tabPage}
                  size={tabSize}
                  onPage={setTabPage}
                  onSize={changeTabSize}
                  head={
                    <tr>
                      <th>Từ → Đến</th>
                      <th className="num">Số tiền</th>
                      <th>Nguồn</th>
                      <th>Luật</th>
                      <th>ML</th>
                      <th>Review</th>
                    </tr>
                  }
                  row={flag => (
                    <tr key={flag.transferId}>
                      <td>
                        <Link to={`/operator/fraud-flags/${flag.transferId}`}>
                          {flag.fromOwnerName ?? '—'} → {flag.toOwnerName ?? '—'}
                        </Link>
                      </td>
                      <td className="num">{formatVnd(flag.amount)}</td>
                      <td>
                        <Tag tone={FLAG_SOURCE_TONE[flag.source]}>
                          <span title={FLAG_SOURCE[flag.source]}>{SOURCE_SHORT[flag.source]}</span>
                        </Tag>
                      </td>
                      <td>
                        <Tag tone={RISK_TONE[flag.riskLevel]}>
                          {flag.score} · {RISK_LEVEL[flag.riskLevel]}
                        </Tag>
                      </td>
                      <td>
                        {flag.mlProbability !== null ? (
                          <span
                            className="mono"
                            title={
                              flag.mlThreshold !== null && flag.mlProbability >= flag.mlThreshold
                                ? 'Vượt ngưỡng'
                                : undefined
                            }
                          >
                            {flag.mlThreshold !== null && flag.mlProbability >= flag.mlThreshold ? (
                              <b>{formatModelOutput(flag.mlProbability)} ▲</b>
                            ) : (
                              formatModelOutput(flag.mlProbability)
                            )}
                          </span>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </td>
                      <td>
                        <Tag tone={REVIEW_TONE[flag.reviewStatus]}>
                          {REVIEW_STATUS[flag.reviewStatus]}
                        </Tag>
                      </td>
                    </tr>
                  )}
                />
              )}

              {detail.data && tab === 'delayed' && (
                <TabTable
                  rows={detail.data.delayedScores}
                  empty="Chưa có giao dịch nào được chấm"
                  page={tabPage}
                  size={tabSize}
                  onPage={setTabPage}
                  onSize={changeTabSize}
                  head={
                    <tr>
                      <th>Giao dịch</th>
                      <th>Model</th>
                      <th className="num">Đầu ra / ngưỡng</th>
                      <th>Thời điểm chấm</th>
                      <th>Kết quả</th>
                    </tr>
                  }
                  row={score => (
                    <tr key={`${score.transferId}-${score.modelId}`}>
                      <td>
                        <Link to={`/operator/fraud-flags/${score.transferId}`} className="mono">
                          {score.transferId.slice(0, 8)}…
                        </Link>
                      </td>
                      <td className="mono">{score.modelId}</td>
                      <td className="num mono">
                        {formatModelOutput(score.probability)} /{' '}
                        {formatModelOutput(score.threshold)}
                      </td>
                      <td>{formatDateTime(score.scoredAt)}</td>
                      <td>
                        <Tag tone={DELAYED_OUTCOME_TONE[score.flagOutcome]}>
                          {DELAYED_OUTCOME[score.flagOutcome]}
                        </Tag>
                      </td>
                    </tr>
                  )}
                />
              )}
            </section>

            <section className="panel detail-side">
              <h2>Thông tin & kết luận</h2>
              <dl className="facts">
                <dt>Điểm cảnh báo đồ thị</dt>
                <dd>
                  <b>{selectedAlert.score}</b> / 100
                </dd>
                <dt>Thời điểm phát hiện</dt>
                <dd>{formatDateTime(selectedAlert.detectedAt)}</dd>
              </dl>
              {detail.data && (
                <div className="mini-stats">
                  {DETAIL_TABS.map(([key]) => (
                    <button
                      key={key}
                      type="button"
                      className="mini-stat"
                      aria-pressed={tab === key}
                      onClick={() => setTab(key)}
                    >
                      <b>{tabStat(detail.data, key)}</b>
                      <span>{STAT_LABEL[key]}</span>
                    </button>
                  ))}
                </div>
              )}

              {selectedAlert.status !== 'OPEN' || alreadyReviewed ? (
                <p role="status" className="notice" data-testid="graph-review-closed">
                  {alreadyReviewed
                    ? 'Cảnh báo này đã được xử lý trước đó.'
                    : `Đã xử lý: ${GRAPH_ALERT_STATUS_LABEL[selectedAlert.status]}`}
                  {selectedAlert.reviewNote ? ` · ${selectedAlert.reviewNote}` : ''}
                </p>
              ) : (
                <form className="col" onSubmit={submitReview}>
                  <fieldset aria-label="Kết luận cảnh báo đồ thị">
                    {DECISIONS.map(([option, hint]) => (
                      <label key={option} className="choice">
                        <input
                          type="radio"
                          name="graph-decision"
                          checked={decision === option}
                          onChange={() => setDecision(option)}
                        />
                        <span>
                          <b>{GRAPH_ALERT_STATUS_LABEL[option]}</b>
                          <span className="muted"> · {hint}</span>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="field">
                    <label htmlFor="graph-note">Ghi chú (không bắt buộc)</label>
                    <textarea
                      id="graph-note"
                      rows={3}
                      maxLength={500}
                      value={note}
                      onChange={event => setNote(event.target.value)}
                    />
                  </div>
                  <ErrorBanner error={review.error} />
                  <button type="submit" disabled={!decision || review.isPending}>
                    Gửi kết luận
                  </button>
                </form>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  );
}
