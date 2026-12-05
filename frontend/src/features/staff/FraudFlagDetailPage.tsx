import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useParams } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Movement, PageHead, Progress, Tag, type Tone } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatContribution, formatModelScore, mlBars } from '../../lib/ml-contribution';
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
  CASE_STATE_TONE,
  DELAYED_OUTCOME,
  DELAYED_OUTCOME_TONE,
  FLAG_SOURCE,
  FLAG_SOURCE_TONE,
  MARK_LABEL,
  MARK_STATE,
  REVIEW_STATUS,
  REVIEW_TONE,
  RISK_LEVEL,
  RISK_TONE,
  RULE_NAME,
} from './labels';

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

type Ml = Schemas['FraudMlDto'];

/** The three features that moved the model's output the most, as bars. */
function TopFeatures({ features }: { features: Ml['topFeatures'] }) {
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

/**
 * The t = 0 model's opinion (ML M5). It never decides: the flag, the level and the hits are the rules'.
 * Its score is not a probability and is not on the scale of the 24-hour model, so it is only shown next
 * to its own threshold.
 */
function ModelPanel({ ml }: { ml: Ml }) {
  const above = ml.probability >= ml.threshold;
  return (
    <section className="panel" data-testid="flag-model">
      <h2>Model t=0 (tham khảo)</h2>
      <dl className="facts">
        <dt>Điểm / ngưỡng</dt>
        <dd className="mono" data-testid="flag-model-output">
          {formatModelScore(ml.probability)} / {formatModelScore(ml.threshold)}
        </dd>
        <dt>Kết quả</dt>
        <dd>
          <Tag tone={above ? 'warn' : 'ok'} data-testid="flag-model-verdict">
            {above ? 'Vượt ngưỡng' : 'Dưới ngưỡng'}
          </Tag>
        </dd>
        <dt>Mã model</dt>
        <dd className="mono">{ml.modelId}</dd>
      </dl>
      <h3>Ba yếu tố ảnh hưởng nhiều nhất</h3>
      <TopFeatures features={ml.topFeatures} />
    </section>
  );
}

type Detail = Schemas['FraudDetailDto'];

interface Assessment {
  key: string;
  at: string;
  stage: string;
  name: string;
  deciding: boolean;
  score: string;
  result: string;
  tone: Tone;
}

/**
 * Every assessment of the transfer, oldest first. Each one keeps the model or rule set, threshold and
 * result it had when it ran: a later one is added, it never rewrites an earlier one.
 */
export function assessmentsOf(data: Detail): Assessment[] {
  const list: Assessment[] = [
    {
      key: 'rules',
      at: data.decidedAt,
      stage: 't=0',
      name: `Sáu luật · bộ luật v${data.ruleSetVersion}`,
      deciding: true,
      score: `${data.score} điểm`,
      result: data.source === 'RULES' ? 'Mở cờ' : 'Không mở cờ',
      tone: data.source === 'RULES' ? 'warn' : 'ok',
    },
  ];
  // Rule set 6 and later: ONE model scored at every mark. Each row keeps the threshold it had, a mark
  // that has not come is said so, and a closed dossier says it closed (what was scored stays).
  if (data.marks.length > 0) {
    for (const mark of data.marks) {
      const stage = MARK_LABEL[mark.hours];
      if (mark.state !== 'DONE' || mark.probability === null || mark.threshold === null) {
        list.push({
          key: `mark-${mark.hours}`,
          at: '',
          stage,
          name: 'Model theo mốc',
          deciding: mark.role === 'FLAG',
          score: '–',
          result: MARK_STATE[mark.state === 'DONE' ? 'MISSING' : mark.state],
          tone: 'info',
        });
        continue;
      }
      const above = mark.probability >= mark.threshold;
      const outcome = mark.flagOutcome ?? 'NONE';
      list.push({
        key: `mark-${mark.hours}`,
        at: mark.scoredAt ?? data.decidedAt,
        stage,
        name: `Model ${mark.modelId ?? ''}`.trim(),
        deciding: mark.role === 'FLAG',
        score: `${formatModelScore(mark.probability)} / ${formatModelScore(mark.threshold)}`,
        // t=0 never opens a flag: it only says whether it would have.
        result:
          mark.role === 'FLAG' ? DELAYED_OUTCOME[outcome] : above ? 'Vượt ngưỡng' : 'Dưới ngưỡng',
        tone: mark.role === 'FLAG' ? DELAYED_OUTCOME_TONE[outcome] : above ? 'warn' : 'ok',
      });
    }
    return list;
  }
  if (data.ml) {
    const above = data.ml.probability >= data.ml.threshold;
    list.push({
      key: 'ml',
      at: data.decidedAt,
      stage: 't=0',
      name: `Model ${data.ml.modelId}`,
      deciding: false,
      score: `${formatModelScore(data.ml.probability)} / ${formatModelScore(data.ml.threshold)}`,
      result: above ? 'Vượt ngưỡng' : 'Dưới ngưỡng',
      tone: above ? 'warn' : 'ok',
    });
  }
  if (data.delayedMl) {
    list.push({
      key: 'delayed',
      at: data.delayedMl.scoredAt,
      stage: 't+24h',
      name: `Model ${data.delayedMl.modelId}`,
      deciding: data.delayedMl.flagOutcome !== 'SHADOW',
      score: `${formatModelScore(data.delayedMl.probability)} / ${formatModelScore(data.delayedMl.threshold)}`,
      result: DELAYED_OUTCOME[data.delayedMl.flagOutcome],
      tone: DELAYED_OUTCOME_TONE[data.delayedMl.flagOutcome],
    });
  }
  return list;
}

function AssessmentsPanel({ data }: { data: Detail }) {
  return (
    <section className="panel" data-testid="flag-assessments">
      <h2>Các lần đánh giá</h2>
      <div className="scroll">
        <table className="compact">
          <thead>
            <tr>
              <th>Đánh giá</th>
              <th>Kết quả</th>
            </tr>
          </thead>
          <tbody>
            {assessmentsOf(data).map(item => (
              <tr key={item.key} data-testid="flag-assessment">
                <td>
                  <b className="mono">{item.stage}</b>{' '}
                  <Tag tone={item.deciding ? 'bad' : 'info'}>
                    {item.deciding ? 'Quyết định' : 'Tham khảo'}
                  </Tag>
                  <div className="muted">{item.name}</div>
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
 * `/operator/fraud-flags/:transferId`. The score is the server's `score` (the sum of the rules
 * that hit; BL-042: the UI never adds them up itself). A flag is reviewed once; afterwards the form
 * is read-only.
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
                  {data.fromOwnerName}{' '}
                  <span className="mono">{data.fromAccountNumber ?? data.fromAccountId}</span>
                  <LockControl data={data} side="from" locking={locking} onOpen={setLocking} />
                </dd>
                <dt>Người nhận</dt>
                <dd>
                  {data.toOwnerName}{' '}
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
                {data.caseState && (
                  <>
                    <dt>Hồ sơ</dt>
                    <dd>
                      <Tag tone={CASE_STATE_TONE[data.caseState]} data-testid="flag-case-state">
                        {CASE_STATE[data.caseState]}
                      </Tag>
                    </dd>
                  </>
                )}
                <dt>Review</dt>
                <dd>
                  <Tag tone={REVIEW_TONE[data.reviewStatus]} data-testid="flag-review-status">
                    {REVIEW_STATUS[data.reviewStatus]}
                  </Tag>
                </dd>
              </dl>
            </section>
            <AssessmentsPanel data={data} />
            {data.source === 'RULES' && (
              <section className="panel">
                <h2>Luật trúng</h2>
                {data.hits.length === 0 ? (
                  <p className="muted">Không có luật nào trúng.</p>
                ) : (
                  <ul className="items">
                    {data.hits.map(hit => (
                      <li key={hit.ruleId} className="item" data-testid="flag-hit">
                        <span className="tile warn">{hit.ruleId}</span>
                        <div className="grow">
                          <b>{RULE_NAME[hit.ruleId]}</b>
                          <div className="muted">{hit.explanation}</div>
                        </div>
                        <b aria-label={`Trọng số ${hit.weight}`}>+{hit.weight}</b>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
            {data.marks.length === 0 && data.ml && <ModelPanel ml={data.ml} />}
            {data.marks.length > 0 &&
              data.marks
                .filter(
                  mark => mark.state === 'DONE' && mark.hours !== 0 && mark.flagOutcome !== 'NONE',
                )
                .map(mark => (
                  <section
                    className="panel"
                    key={mark.hours}
                    data-testid={`flag-mark-${mark.hours}`}
                  >
                    <h2>Model {MARK_LABEL[mark.hours]}: ba yếu tố ảnh hưởng nhiều nhất</h2>
                    <TopFeatures features={mark.topFeatures} />
                  </section>
                ))}
            {data.marks.length === 0 && data.delayedMl && (
              <section className="panel" data-testid="flag-delayed-ml">
                <h2>
                  {data.source === 'DELAYED_ML_V2' ? 'Model t+24h: lý do mở cờ' : 'Model t+24h'}
                </h2>
                <dl className="facts">
                  <dt>Điểm / ngưỡng</dt>
                  <dd className="mono">
                    {formatModelScore(data.delayedMl.probability)} /{' '}
                    {formatModelScore(data.delayedMl.threshold)}
                  </dd>
                  <dt>Kết quả</dt>
                  <dd>
                    <Tag
                      tone={DELAYED_OUTCOME_TONE[data.delayedMl.flagOutcome]}
                      data-testid="flag-delayed-outcome"
                    >
                      {DELAYED_OUTCOME[data.delayedMl.flagOutcome]}
                    </Tag>
                  </dd>
                  <dt>Mã model</dt>
                  <dd className="mono">{data.delayedMl.modelId}</dd>
                  <dt>Thời điểm chấm</dt>
                  <dd>{formatDateTime(data.delayedMl.scoredAt)}</dd>
                </dl>
                {data.delayedMl.flagOutcome !== 'NONE' && (
                  <>
                    <h3>Ba yếu tố ảnh hưởng nhiều nhất</h3>
                    <TopFeatures features={data.delayedMl.topFeatures} />
                  </>
                )}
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
                          <b>{alert.score} điểm</b>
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
