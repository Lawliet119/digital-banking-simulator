import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { formatVnd } from '../../lib/money';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { LOCK_REASON_LABEL, isLockReason } from './lock-reason';

type Request = Schemas['ApprovalRequestDto'];

const KIND: Record<Request['kind'], string> = { DEPOSIT: 'Nạp tiền', UNLOCK: 'Mở khóa' };
const STATUS: Record<Request['status'], { label: string; tone: 'warn' | 'ok' | 'bad' }> = {
  PENDING: { label: 'Chờ duyệt', tone: 'warn' },
  APPROVED: { label: 'Đã duyệt', tone: 'ok' },
  REJECTED: { label: 'Từ chối', tone: 'bad' },
};

/** `/operator/approvals`: the maker-checker queue. A request filed by the caller cannot be decided by them. */
export function ApprovalsPage() {
  const api = useApi();
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['operator', 'approvals'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () => call(api.GET('/v1/operator/approvals')),
  });
  const decide = useMutation({
    mutationFn: ({ id, verb }: { id: string; verb: 'approve' | 'reject' }) =>
      call(
        verb === 'approve'
          ? api.POST('/v1/operator/approvals/{id}/approve', { params: { path: { id } } })
          : api.POST('/v1/operator/approvals/{id}/reject', { params: { path: { id } } }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['operator'] }),
  });
  const items = list.data?.items ?? [];

  return (
    <>
      <PageHead title="Chờ duyệt" />
      <ErrorBanner error={list.error ?? decide.error} />
      <section className="panel scroll">
        {items.length === 0 ? (
          <p className="empty">Không có yêu cầu.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Loại</th>
                <th>Khách hàng</th>
                <th>Nội dung</th>
                <th>Gửi lúc</th>
                <th>Trạng thái</th>
                <th className="num">Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {items.map(item => (
                <tr key={item.id} data-testid="approval-row">
                  <td>{KIND[item.kind]}</td>
                  <td>
                    <b>{item.ownerName ?? '–'}</b>
                    <div className="muted mono">{item.accountNumber}</div>
                  </td>
                  <td>
                    {item.kind === 'DEPOSIT' && item.amount ? (
                      <b>{formatVnd(item.amount)}</b>
                    ) : (
                      <>
                        {item.lockReason && (
                          <Tag tone="bad">
                            {isLockReason(item.lockReason)
                              ? LOCK_REASON_LABEL[item.lockReason]
                              : item.lockReason}
                          </Tag>
                        )}{' '}
                        {item.reason}
                      </>
                    )}
                  </td>
                  <td>{formatDateTime(item.createdAt)}</td>
                  <td>
                    <Tag tone={STATUS[item.status].tone} data-testid="approval-status">
                      {STATUS[item.status].label}
                    </Tag>
                  </td>
                  <td className="num">
                    {item.status === 'PENDING' &&
                      (item.mine ? (
                        <span className="muted" data-testid="approval-mine">
                          Bạn đã gửi
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="chip"
                            disabled={decide.isPending}
                            onClick={() => decide.mutate({ id: item.id, verb: 'approve' })}
                          >
                            Duyệt
                          </button>{' '}
                          <button
                            type="button"
                            className="chip"
                            disabled={decide.isPending}
                            onClick={() => decide.mutate({ id: item.id, verb: 'reject' })}
                          >
                            Từ chối
                          </button>
                        </>
                      ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
