import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Movement, PageHead, Progress, Tag, type Tone } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatContribution, mlBars } from '../../lib/ml-contribution';
import {
  GRAPH_ALERT_STATUS_LABEL,
  GRAPH_ALERT_STATUS_TONE,
  GRAPH_PATTERN_LABEL,
  GRAPH_PATTERN_TONE,
} from '../../lib/ml-models';
import { formatVnd } from '../../lib/money';
import { ACCOUNT_STATUS, TRANSFER_TYPE } from '../customer/labels';
import { AccountStatusPanel } from './AccountStatusPanel';
import { FLAG_LOCK_REASON, lockableSides, type FlagSide } from './flag-lock';
import {
  CASE_STATE,
  CLOSED_BY,
  CASE_STATE_TONE,
  FLAG_SOURCE,
  FLAG_SOURCE_TONE,
  MARK_LABEL,
  MARK_STATE,
  REVIEW_STATUS,
  REVIEW_TONE,
  RISK_LEVEL,
  RISK_TONE,
} from './labels';
import { RevealName } from './RevealName';

type Decision = 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE';

const DECISIONS: [Decision, string][] = [
  ['CONFIRMED_FRAUD', 'Cân nhắc khóa tài khoản'],
  ['FALSE_POSITIVE', 'Giao dịch hợp lệ'],
];

const RADIUS = 50;
const LENGTH = 2 * Math.PI * RADIUS;

/** The server's score as a ring; the number in the middle is the value itself. */
function Gauge({ score, color }: { score: number; color: string }) {
  const filled = (Math.min(100, Math.max(0, score)) / 100) * LENGTH;
  return (
    <svg width="160" height="160" viewBox="0 0 120 120" role="img" aria-label={`Điểm ${score}`}>
      <circle cx="60" cy="60" r={RADIUS} fill="none" stroke="#e9ecf0" strokeWidth="10" />
      <circle
        cx="60"
        cy="60"
        r={RADIUS}
        fill="none"
        stroke={color}
        strokeWidth="10"
        strokeLinecap="round"
        strokeDasharray={`${filled} ${LENGTH}`}
        transform="rotate(-90 60 60)"
      />
      <text
        x="60"
        y="66"
        textAnchor="middle"
        fontSize="30"
        fontWeight="800"
        fill="#0b0f19"
        data-testid="flag-score"
      >
        {score}
      </text>
      <text x="60" y="84" textAnchor="middle" fontSize="9" fill="#8a919d">
        trên 100
      </text>
    </svg>
  );
}

type Detail = Schemas['FraudDetailDto'];

/** The reasons that moved the score the most, as bars. */
function TopFeatures({ features }: { features: Detail['topFeatures'] }) {
  const bars = mlBars(features);
  return (
    <ul className="items">
      {bars.map(bar => (
        <li key={bar.label} className="item" data-testid="flag-model-feature">
          <div className="grow">
            <b>{bar.label}</b>
            <Progress percent={bar.percent} label={bar.label} />
          </div>
          <b
            aria-label={`${bar.raises ? 'Làm tăng' : 'Làm giảm'} ${formatContribution(bar.contribution)}`}
          >
            {formatContribution(bar.contribution)}
          </b>
        </li>
      ))}
    </ul>
  );
}

interface Assessment {
  key: string;
  at: string;
  stage: string;
  score: string;
  result: string;
  tone: Tone;
}

const LEVEL_TONE = { LOW: 'ok', MEDIUM: 'warn', HIGH: 'bad' } as const satisfies Record<
  string,
  Tone
>;
const LEVEL_NAME = { LOW: 'Thấp', MEDIUM: 'Trung bình', HIGH: 'Cao' } as const;

/**
 * The score of every mark, oldest first. A mark that has not come, or that the dossier closed before, says so;
 * what was scored stays. A flag of an older rule set has no marks: its one score is the t=0 row.
 */
export function assessmentsOf(data: Detail): Assessment[] {
  if (data.marks.length === 0) {
    return [
      {
        key: 'mark-0',
        at: data.decidedAt,
        stage: MARK_LABEL[0],
        score: `${data.score} điểm`,
        result: RISK_LEVEL[data.riskLevel],
        tone: RISK_TONE[data.riskLevel],
      },
    ];
  }
  return data.marks.map(mark => {
    if (mark.state !== 'DONE' || mark.score === null || mark.level === null) {
      return {
        key: `mark-${mark.hours}`,
        at: '',
        stage: MARK_LABEL[mark.hours],
        score: '–',
        result: MARK_STATE[mark.state === 'DONE' ? 'MISSING' : mark.state],
        tone: 'info' as const,
      };
    }
    return {
      key: `mark-${mark.hours}`,
      at: mark.scoredAt ?? data.decidedAt,
      stage: MARK_LABEL[mark.hours],
      score: `${mark.score} điểm`,
      result: LEVEL_NAME[mark.level],
      tone: LEVEL_TONE[mark.level],
    };
  });
}

function AssessmentsPanel({ data }: { data: Detail }) {
  return (
    <section className="panel" data-testid="flag-assessments">
      <h2>Điểm theo mốc</h2>
      <div className="scroll">
        <table className="compact">
          <thead>
            <tr>
              <th>Mốc</th>
              <th>Điểm</th>
            </tr>
          </thead>
          <tbody>
            {assessmentsOf(data).map(item => (
              <tr key={item.key} data-testid="flag-assessment">
                <td>
                  <b className="mono">{item.stage}</b>
                  <div className="muted">{item.at ? formatDateTime(item.at) : '–'}</div>
                </td>
                <td>
                  <Tag tone={item.tone}>{item.result}</Tag>
                  <div className="mono muted">{item.score}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const LOCK_LABEL: Record<FlagSide, string> = {
  from: 'Khóa tài khoản gửi',
  to: 'Khóa tài khoản nhận',
};

/**
 * The lock button of one side of a flag, or its state when the account is already locked. It only opens
 * the lock box (reason `CONFIRMED_FRAUD` filled in): the staff still confirm there. Reviewing a flag never
 * locks anything, because the receiver may be a victim who was used.
 */
function LockControl({
  data,
  side,
  locking,
  onOpen,
}: {
  data: Detail;
  side: FlagSide;
  locking: FlagSide | undefined;
  onOpen: (side: FlagSide) => void;
}) {
  const status = side === 'from' ? data.fromAccountStatus : data.toAccountStatus;
  if (status === 'LOCKED') {
    return (
      <>
        {' '}
        <Tag tone="bad" data-testid={`flag-${side}-locked`}>
          {ACCOUNT_STATUS.LOCKED}
        </Tag>
      </>
    );
  }
  if (!lockableSides(data).includes(side)) return null;
  return (
    <>
      {' '}
      <button
        type="button"
        className="chip"
        data-testid={`flag-lock-${side}`}
        aria-pressed={locking === side}
        onClick={() => onOpen(side)}
      >
        {LOCK_LABEL[side]}
      </button>
    </>
  );
}

/**
 * `/operator/fraud-flags/:transferId`. The score is the server's `score` (0-100, from the model; BL-042: the
 * UI never computes it). A flag is reviewed once; afterwards the form is read-only.
 */
export function FraudFlagDetailPage() {
  const { transferId = '' } = useParams();
  const api = useApi();
  const queryClient = useQueryClient();
  const key = ['operator', 'fraud-flags', 'detail', transferId];
  const flag = useQuery({
    queryKey: key,
    queryFn: () =>
      call(api.GET('/v1/operator/fraud-flags/{transferId}', { params: { path: { transferId } } })),
  });
  const [decision, setDecision] = useState<Decision | ''>('');
  const [note, setNote] = useState('');
  const [locking, setLocking] = useState<FlagSide | undefined>();
  const review = useMutation({
    mutationFn: (chosen: Decision) =>
      call(
        api.POST('/v1/operator/fraud-flags/{transferId}/review', {
          params: { path: { transferId } },
          body: { decision: chosen, ...(note.trim() ? { note: note.trim() } : {}) },
        }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['operator'] }),
  });

  if (flag.error instanceof ApiProblem && flag.error.status === 404) {
    return (
      <section className="panel">
        <h1>Không tìm thấy cờ</h1>
        <Link to="/operator/fraud-flags">Về danh sách cờ</Link>
      </section>
    );
  }
  const data = flag.data;
  const alreadyReviewed =
    review.error instanceof ApiProblem && review.error.errorCode === 'FLAG_ALREADY_REVIEWED';

  function submit(event: FormEvent) {
    event.preventDefault();
    if (decision) review.mutate(decision);
  }

  return (
    <>
      <PageHead title="Chi tiết cờ gian lận" sub={<span className="mono">{data?.transferId}</span>}>
        <Link to="/operator/fraud-flags" className="button secondary">
          Về danh sách
        </Link>
      </PageHead>
      <ErrorBanner error={flag.error} />
      {flag.isPending && <p aria-busy="true">Đang tải…</p>}
      {data && (
        <div className="split">
          <div className="col">
            <section className="panel">
              <div className="row" style={{ gap: '1rem 1.75rem' }}>
                <Gauge
                  score={data.score}
                  color={data.riskLevel === 'HIGH' ? '#dc2626' : '#f59e0b'}
                />
                <div className="col grow" style={{ minWidth: '11rem' }}>
                  <Tag tone={RISK_TONE[data.riskLevel]}>Mức {RISK_LEVEL[data.riskLevel]}</Tag>
                  <div className="big">{formatVnd(data.amount)}</div>
                </div>
              </div>
              <dl className="facts">
                <dt>Người gửi</dt>
                <dd>
                  {data.fromOwnerName && (
                    <RevealName accountId={data.fromAccountId} masked={data.fromOwnerName} />
                  )}{' '}
                  <span className="mono">{data.fromAccountNumber ?? data.fromAccountId}</span>
                  <LockControl data={data} side="from" locking={locking} onOpen={setLocking} />
                </dd>
                <dt>Người nhận</dt>
                <dd>
                  {data.toOwnerName && (
                    <RevealName accountId={data.toAccountId} masked={data.toOwnerName} />
                  )}{' '}
                  <span className="mono">{data.toAccountNumber ?? data.toAccountId}</span>
                  <LockControl data={data} side="to" locking={locking} onOpen={setLocking} />
                </dd>
                <dt>Thời điểm</dt>
                <dd>{formatDateTime(data.createdAt)}</dd>
                <dt>Nguồn cờ</dt>
                <dd>
                  <Tag tone={FLAG_SOURCE_TONE[data.source]} data-testid="flag-source">
                    {FLAG_SOURCE[data.source]}
                  </Tag>
                </dd>
                <dt>Phiên bản luật</dt>
                <dd>{data.ruleSetVersion}</dd>
                <dt>Hồ sơ</dt>
                <dd>
                  <Tag tone={CASE_STATE_TONE[data.caseState]} data-testid="flag-case-state">
                    {CASE_STATE[data.caseState]}
                  </Tag>
                </dd>
                <dt>Review</dt>
                <dd>
                  <Tag tone={REVIEW_TONE[data.reviewStatus]} data-testid="flag-review-status">
                    {REVIEW_STATUS[data.reviewStatus]}
                  </Tag>
                  {(data.closedByAction === 'ACCOUNT_LOCK' ||
                    data.closedByAction === 'RING_DISMISS') && (
                    <Tag tone="info" data-testid="flag-closed-by">
                      {CLOSED_BY[data.closedByAction]}
                    </Tag>
                  )}
                </dd>
              </dl>
            </section>
            <AssessmentsPanel data={data} />
            {data.topFeatures.length > 0 && (
              <section className="panel" data-testid="flag-model">
                <h2>Ba lý do chính</h2>
                <TopFeatures features={data.topFeatures} />
              </section>
            )}
            <section className="panel" data-testid="flag-related-graph-alerts">
              <div className="row between">
                <h2>Cảnh báo đồ thị liên quan ({data.relatedGraphAlerts.length})</h2>
                <Link to="/operator/graph-alerts" className="chip">
                  Tất cả đồ thị
                </Link>
              </div>
              {data.relatedGraphAlerts.length === 0 ? (
                <p className="muted">Không có cảnh báo đồ thị liên quan.</p>
              ) : (
                <ul className="items">
                  {data.relatedGraphAlerts.map(alert => (
                    <li key={alert.id} className="item">
                      <div className="grow">
                        <div className="row">
                          <Tag tone={GRAPH_PATTERN_TONE[alert.pattern]}>
                            {GRAPH_PATTERN_LABEL[alert.pattern]}
                          </Tag>
                          <Tag tone={GRAPH_ALERT_STATUS_TONE[alert.status]}>
                            {GRAPH_ALERT_STATUS_LABEL[alert.status]}
                          </Tag>
                        </div>
                        <div className="muted">
                          #{alert.id} · {alert.accountCount} TK · {alert.transferCount} GD ·{' '}
                          {formatDateTime(alert.detectedAt)}
                        </div>
                      </div>
                      <Link
                        to={`/operator/graph-alerts?alertId=${alert.id}`}
                        className="chip"
                        aria-pressed="true"
                      >
                        Xem sơ đồ đồ thị →
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="panel">
              <h2>Giao dịch gần đây của tài khoản gửi</h2>
              {data.recentTransactions.length === 0 ? (
                <p className="muted">Không có.</p>
              ) : (
                <ul className="items">
                  {data.recentTransactions.map(item => (
                    <li key={item.entryId} className="item">
                      <Movement
                        direction={item.direction}
                        title={TRANSFER_TYPE[item.type]}
                        subtitle={item.counterpartyAccountNumber}
                        amount={item.amount}
                        balanceAfter={item.balanceAfter}
                        at={item.createdAt}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
          <div className="col">
            {locking && (
              <AccountStatusPanel
                key={locking}
                account={{
                  id: locking === 'from' ? data.fromAccountId : data.toAccountId,
                  status: 'ACTIVE',
                  ownerName: locking === 'from' ? data.fromOwnerName : data.toOwnerName,
                  accountNumber: locking === 'from' ? data.fromAccountNumber : data.toAccountNumber,
                }}
                initialReason={FLAG_LOCK_REASON}
                onChanged={() => queryClient.invalidateQueries({ queryKey: ['operator'] })}
                onClose={() => setLocking(undefined)}
              />
            )}
            <section className="panel">
              <h2>Kết luận</h2>
              {data.reviewStatus !== 'OPEN' || review.isSuccess || alreadyReviewed ? (
                <p role="status" className="notice" data-testid="review-closed">
                  {alreadyReviewed ? 'Cờ này đã được review.' : 'Đã review: '}
                  {!alreadyReviewed && REVIEW_STATUS[data.reviewStatus]}
                </p>
              ) : (
                <form className="col" onSubmit={submit}>
                  <fieldset aria-label="Kết luận">
                    {DECISIONS.map(([option, hint]) => (
                      <label key={option} className="choice">
                        <input
                          type="radio"
                          name="decision"
                          checked={decision === option}
                          onChange={() => setDecision(option)}
                        />
                        <span>
                          <b>{REVIEW_STATUS[option]}</b>
                          <span className="muted"> · {hint}</span>
                        </span>
                      </label>
                    ))}
                  </fieldset>
                  <div className="field">
                    <label htmlFor="note">Ghi chú (không bắt buộc)</label>
                    <textarea
                      id="note"
                      rows={3}
                      maxLength={500}
                      value={note}
                      onChange={event => setNote(event.target.value)}
                    />
                  </div>
                  <ErrorBanner error={review.error} />
                  <button type="submit" disabled={!decision || review.isPending}>
                    Gửi review
                  </button>
                  <p className="muted">Mỗi cờ chỉ review được một lần.</p>
                </form>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  );
}
