import type { Schemas } from '../../api/client';
import { Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatVnd } from '../../lib/money';
import { patternLabel } from './labels';
import { ReadField, Section } from './TaskLayout';

/** What the checker sees of the account before deciding: its money, then its flags and alerts. */
export function TaskReview({ review }: { review: Schemas['TaskReviewDto'] }) {
  return (
    <div className="tf-group" data-testid="task-review">
      <Section title="Tài khoản">
        <ReadField label="Số dư" testId="review-balance">
          {formatVnd(review.balance)}
        </ReadField>
        <div className="tf-full">
          <h3>Giao dịch gần đây</h3>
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
        </div>
      </Section>
      <Section title="Cờ và cảnh báo">
        <div className="tf-full">
          <h3>Cờ gian lận</h3>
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
          <h3>Cảnh báo rửa tiền</h3>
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
        </div>
      </Section>
    </div>
  );
}
