import type { Schemas } from '../../api/client';
import { Tag } from '../../components/ui';
import { groupAccountNumber } from '../../lib/account-number';
import { formatDateTime } from '../../lib/dates';
import { formatVnd } from '../../lib/money';

/** The transfer a customer's request is about (ADR-28), as rows of the facts of a task. */
export function TransferFacts({ transfer }: { transfer: Schemas['TaskTransferDto'] }) {
  return (
    <>
      <dt>Số tiền</dt>
      <dd>{formatVnd(transfer.amount)}</dd>
      <dt>Chuyển lúc</dt>
      <dd>{formatDateTime(transfer.createdAt)}</dd>
      <dt>Người nhận</dt>
      <dd data-testid="task-recipient">
        {transfer.recipientName ?? '–'}{' '}
        {transfer.recipientAccountNumber && (
          <span className="mono">{groupAccountNumber(transfer.recipientAccountNumber)}</span>
        )}
      </dd>
      <dt>Trạng thái giao dịch</dt>
      <dd>{transfer.status === 'COMPLETED' ? 'Hoàn tất' : 'Bị từ chối'}</dd>
      {transfer.fraudRiskLevel && (
        <>
          <dt>Cờ gian lận</dt>
          <dd>
            <Tag tone="bad">{transfer.fraudRiskLevel}</Tag>
          </dd>
        </>
      )}
    </>
  );
}
