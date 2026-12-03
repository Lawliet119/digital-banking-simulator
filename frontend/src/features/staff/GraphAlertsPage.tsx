import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon, type IconName } from '../../components/Icon';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import {
  GRAPH_ALERT_STATUS_LABEL,
  GRAPH_ALERT_STATUS_TONE,
  GRAPH_PATTERN_LABEL,
  GRAPH_PATTERN_TONE,
  type GraphAlertStatus,
  type GraphPattern,
} from '../../lib/ml-models';
import { POLL_INTERVAL_MS } from '../../lib/polling';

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
  ['REVIEWED', 'Xác nhận đã xem xét và ghi nhận mẫu dòng tiền'],
  ['DISMISSED', 'Bỏ qua (ví dụ giao dịch bình thường / cửa hàng)'],
];

/** `/operator/graph-alerts`: staff view of Neo4j graph alerts (G4) with one-time append-only review. */
export function GraphAlertsPage() {
  const api = useApi();
  const queryClient = useQueryClient();
  const [pattern, setPattern] = useState<PatternFilter>('');
  const [status, setStatus] = useState<StatusFilter>('OPEN');
  const [selected, setSelected] = useState<AlertItem | null>(null);
  const [decision, setDecision] = useState<ReviewDecision | ''>('');
  const [note, setNote] = useState('');

  const alerts = useQuery({
    queryKey: ['operator', 'graph-alerts', pattern, status],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () =>
      call(
        api.GET('/v1/operator/graph-alerts', {
          params: {
            query: {
              limit: 50,
              ...(pattern ? { pattern } : {}),
              ...(status ? { status } : {}),
            },
          },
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
    onSuccess: updated => {
      const savedNote = note.trim() || null;
      setSelected(prev =>
        prev && prev.id === updated.alertId
          ? {
              ...prev,
              status: updated.status,
              reviewedAt: updated.reviewedAt,
              reviewNote: savedNote,
            }
          : prev,
      );
      setDecision('');
      setNote('');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['operator', 'graph-alerts'] }),
  });

  const items = alerts.data?.items ?? [];
  const counts = alerts.data?.counts;
  const alreadyReviewed =
    review.error instanceof ApiProblem && review.error.errorCode === 'ALERT_ALREADY_REVIEWED';

  function openAlert(item: AlertItem) {
    setSelected(item);
    setDecision('');
    setNote('');
    review.reset();
  }

  function submitReview(event: FormEvent) {
    event.preventDefault();
    if (!selected || !decision) return;
    review.mutate({ alertId: selected.id, chosen: decision });
  }

  return (
    <>
      <PageHead
        title="Cảnh báo đồ thị"
        sub="Mẫu dòng tiền phát hiện từ lớp đồ thị Neo4j. Tự làm mới mỗi 10 giây."
      />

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

      <p className="notice">
        Cảnh báo đồ thị chỉ hiển thị cho nhân viên tham khảo, chưa cộng điểm vào cờ gian lận và
        không tự khóa tài khoản. Mỗi cảnh báo chỉ ghi kết luận một lần vào bảng chỉ-thêm.
      </p>

      <div className={selected ? 'split' : 'col'}>
        <section className="panel">
          <div className="row between">
            <div className="row" role="group" aria-label="Lọc theo mẫu đồ thị">
              {PATTERNS.map(([value, label]) => (
                <button
                  key={label}
                  type="button"
                  className="chip"
                  aria-pressed={pattern === value}
                  onClick={() => setPattern(value)}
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
                  onClick={() => setStatus(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <ErrorBanner error={alerts.error} />
          {alerts.isSuccess && items.length === 0 && (
            <p className="empty">Không có cảnh báo đồ thị nào.</p>
          )}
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
                  {items.map(item => (
                    <tr key={item.id} data-testid="graph-alert-row">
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
                          aria-pressed={selected?.id === item.id}
                          onClick={() => openAlert(item)}
                        >
                          Chi tiết
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {selected && (
          <section className="panel" data-testid="graph-alert-detail">
            <div className="row between">
              <h2>Cảnh báo #{selected.id}</h2>
              <button type="button" className="chip" onClick={() => setSelected(null)}>
                Đóng
              </button>
            </div>
            <dl className="facts">
              <dt>Mẫu phát hiện</dt>
              <dd>
                <Tag tone={GRAPH_PATTERN_TONE[selected.pattern]}>
                  {GRAPH_PATTERN_LABEL[selected.pattern]}
                </Tag>
              </dd>
              <dt>Điểm cảnh báo</dt>
              <dd>
                <b>{selected.score}</b> / 100
              </dd>
              <dt>Thời điểm phát hiện</dt>
              <dd>{formatDateTime(selected.detectedAt)}</dd>
              <dt>Trạng thái</dt>
              <dd>
                <Tag tone={GRAPH_ALERT_STATUS_TONE[selected.status]}>
                  {GRAPH_ALERT_STATUS_LABEL[selected.status]}
                </Tag>
              </dd>
              <dt>Tài khoản liên quan ({selected.accounts.length})</dt>
              <dd className="mono">{selected.accounts.map(id => id.slice(0, 8)).join(', ')}</dd>
              <dt>Giao dịch liên quan ({selected.transferIds.length})</dt>
              <dd className="mono">{selected.transferIds.map(id => id.slice(0, 8)).join(', ')}</dd>
            </dl>

            {selected.status !== 'OPEN' || alreadyReviewed ? (
              <p role="status" className="notice" data-testid="graph-review-closed">
                {alreadyReviewed
                  ? 'Cảnh báo này đã được xử lý trước đó.'
                  : `Đã xử lý: ${GRAPH_ALERT_STATUS_LABEL[selected.status]}`}
                {selected.reviewNote ? ` · ${selected.reviewNote}` : ''}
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
        )}
      </div>
    </>
  );
}
