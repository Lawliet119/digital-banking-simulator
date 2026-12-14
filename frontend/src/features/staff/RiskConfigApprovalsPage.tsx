import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { readModel, readThresholds } from '../../lib/risk-config';

type Request = Schemas['RiskConfigApprovalDto'];

const STATUS: Record<Request['status'], { label: string; tone: 'warn' | 'ok' | 'bad' }> = {
  PENDING: { label: 'Chờ duyệt', tone: 'warn' },
  APPROVED: { label: 'Đã duyệt', tone: 'ok' },
  REJECTED: { label: 'Từ chối', tone: 'bad' },
};

/** `/admin/risk-config/approvals`: configurations filed by an admin, waiting for another admin. */
export function RiskConfigApprovalsPage() {
  const api = useApi();
  const queryClient = useQueryClient();
  const list = useQuery({
    queryKey: ['admin', 'risk-config', 'approvals'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () => call(api.GET('/v1/admin/risk-config/approvals')),
  });
  const decide = useMutation({
    mutationFn: ({ id, verb }: { id: string; verb: 'approve' | 'reject' }) =>
      call(
        verb === 'approve'
          ? api.POST('/v1/admin/risk-config/approvals/{id}/approve', { params: { path: { id } } })
          : api.POST('/v1/admin/risk-config/approvals/{id}/reject', { params: { path: { id } } }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['admin', 'risk-config'] }),
  });
  const items = list.data?.items ?? [];

  return (
    <>
      <PageHead title="Cấu hình chờ duyệt">
        <Link to="/admin/risk-config" className="button secondary">
          Quay lại
        </Link>
      </PageHead>
      <ErrorBanner error={list.error ?? decide.error} />
      <section className="panel scroll">
        {items.length === 0 ? (
          <p className="empty">Không có yêu cầu.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Gửi lúc</th>
                <th>Model</th>
                <th>Ngưỡng</th>
                <th>Trạng thái</th>
                <th className="num">Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {items.map(item => {
                const model = readModel(item.config);
                const thresholds = readThresholds(item.config);
                return (
                  <tr key={item.id} data-testid="risk-approval-row" data-approval-id={item.id}>
                    <td>{formatDateTime(item.createdAt)}</td>
                    <td className="mono">{model?.modelId ?? '—'}</td>
                    <td>{thresholds ? `${thresholds.medium} / ${thresholds.high}` : '—'}</td>
                    <td>
                      <Tag tone={STATUS[item.status].tone} data-testid="risk-approval-status">
                        {STATUS[item.status].label}
                      </Tag>
                      {item.version !== null && <> · phiên bản {item.version}</>}
                    </td>
                    <td className="num">
                      {item.status === 'PENDING' &&
                        (item.mine ? (
                          <span className="muted" data-testid="risk-approval-mine">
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
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
