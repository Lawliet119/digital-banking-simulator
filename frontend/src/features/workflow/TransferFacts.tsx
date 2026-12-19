import type { Schemas } from '../../api/client';
import { Tag } from '../../components/ui';
import { groupAccountNumber } from '../../lib/account-number';
import { formatDateTime } from '../../lib/dates';
import { formatVnd } from '../../lib/money';
import { ReadField } from './TaskLayout';

/** The transfer a customer's request is about (ADR-28), as cells of a block of a task. */
export function TransferFacts({ transfer }: { transfer: Schemas['TaskTransferDto'] }) {
  return (
    <>
      <ReadField label="Số tiền">{formatVnd(transfer.amount)}</ReadField>
      <ReadField label="Chuyển lúc">{formatDateTime(transfer.createdAt)}</ReadField>
      <ReadField label="Người nhận" testId="task-recipient">
        {transfer.recipientName ?? '–'}
      </ReadField>
      <ReadField label="Tài khoản nhận" mono>
        {transfer.recipientAccountNumber
          ? groupAccountNumber(transfer.recipientAccountNumber)
          : '–'}
      </ReadField>
      <ReadField label="Trạng thái giao dịch">
        {transfer.status === 'COMPLETED' ? 'Hoàn tất' : 'Bị từ chối'}
      </ReadField>
      {transfer.fraudRiskLevel && (
        <ReadField label="Cờ gian lận">
          <Tag tone="bad">{transfer.fraudRiskLevel}</Tag>
        </ReadField>
      )}
    </>
  );
}
