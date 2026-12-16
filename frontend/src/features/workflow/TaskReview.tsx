import type { Schemas } from '../../api/client';
import { Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatVnd } from '../../lib/money';
import { patternLabel } from './labels';

/** What the checker sees of the account before deciding: its money, then its flags and alerts. */
export function TaskReview({ review }: { review: Schemas['TaskReviewDto'] }) {
  return (
    <div className="split" data-testid="task-review">
      <section className="panel">
        <h2>Tài khoản</h2>
        <dl className="facts">
          <dt>Số dư</dt>
          <dd data-testid="review-balance">{formatVnd(review.balance)}</dd>
        </dl>
        <h2>Giao dịch gần đây</h2>
        {review.transactions.length === 0 ? (
          <p className="muted">Không có</p>
        ) : (
          <dl className="facts">
            {review.transactions.map((line, index) => (
              <div key={index} style={{ display: 'contents' }}>
                <dt>{formatDateTime(line.createdAt)}</dt>
                <dd>
                  {line.direction === 'CREDIT' ? '+' : '−'}
                  {formatVnd(line.amount)}
                  {line.note ? ` · ${line.note}` : ''}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </section>
      <section className="panel">
        <h2>Cờ gian lận</h2>
        {review.fraudFlags.length === 0 ? (
          <p className="muted">Không có</p>
        ) : (
          <dl className="facts">
            {review.fraudFlags.map(flag => (
              <div key={flag.id} style={{ display: 'contents' }}>
                <dt>{formatDateTime(flag.createdAt)}</dt>
                <dd className="row">
                  <Tag tone={flag.riskLevel === 'HIGH' ? 'bad' : 'warn'}>{flag.riskLevel}</Tag>
                  <Tag tone="info">{flag.status}</Tag>
                </dd>
              </div>
            ))}
          </dl>
        )}
        <h2>Cảnh báo rửa tiền</h2>
        {review.graphAlerts.length === 0 ? (
          <p className="muted">Không có</p>
        ) : (
          <dl className="facts">
            {review.graphAlerts.map(alert => (
              <div key={alert.id} style={{ display: 'contents' }}>
                <dt>{formatDateTime(alert.detectedAt)}</dt>
                <dd className="row">
                  {patternLabel(alert.pattern)}
                  <Tag tone="info">{alert.status}</Tag>
                </dd>
              </div>
            ))}
          </dl>
        )}
      </section>
    </div>
  );
}
