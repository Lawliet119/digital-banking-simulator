import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { call } from '../../../api/client';
import { useApi } from '../../../auth/AuthProvider';
import { ErrorBanner } from '../../../components/ErrorBanner';
import { Icon } from '../../../components/Icon';
import { PageHead, Tag } from '../../../components/ui';
import { formatDateTime } from '../../../lib/dates';
import { versionStatus } from './status';

/** `/workflow/builder/:id/versions`: the versions of one workflow, newest first. */
export function VersionsPage() {
  const { id = '' } = useParams();
  const api = useApi();
  const navigate = useNavigate();
  const queries = useQueryClient();
  const [retiring, setRetiring] = useState<string>();
  const workflows = useQuery({
    queryKey: ['workflow', 'admin', 'list'],
    queryFn: () => call(api.GET('/v1/admin/workflows')),
  });
  const versions = useQuery({
    queryKey: ['workflow', 'admin', 'versions', id],
    queryFn: () => call(api.GET('/v1/admin/workflows/{id}/versions', { params: { path: { id } } })),
  });
  const refresh = () => void queries.invalidateQueries({ queryKey: ['workflow', 'admin'] });

  const draft = useMutation({
    mutationFn: (fromVersionId: string | undefined) =>
      call(
        api.POST('/v1/admin/workflows/{id}/versions', {
          params: { path: { id } },
          body: fromVersionId ? { fromVersionId } : {},
        }),
      ),
    onSuccess: made => {
      refresh();
      void navigate(`/workflow/builder/versions/${made.id}`);
    },
  });
  const retire = useMutation({
    mutationFn: (versionId: string) =>
      call(
        api.POST('/v1/admin/workflow-versions/{id}/deactivate', {
          params: { path: { id: versionId } },
        }),
      ),
    onSettled: () => {
      setRetiring(undefined);
      refresh();
    },
  });

  const workflow = workflows.data?.find(item => item.id === id);

  return (
    <>
      <PageHead
        title={
          <>
            <Link to="/workflow/builder" aria-label="Workflow Builder">
              <Icon name="chevron-left" size={22} />
            </Link>{' '}
            {workflow?.name ?? 'Phiên bản'}
          </>
        }
      >
        <button type="button" className="chip" onClick={refresh}>
          <Icon name="arrow" size={16} /> Làm mới
        </button>
        <button type="button" disabled={draft.isPending} onClick={() => draft.mutate(undefined)}>
          <Icon name="plus" size={16} /> Bản nháp mới
        </button>
      </PageHead>
      <ErrorBanner error={versions.error ?? draft.error ?? retire.error} />
      <section className="panel scroll">
        <table>
          <thead>
            <tr>
              <th>Phiên bản</th>
              <th>Trạng thái</th>
              <th>Tạo bởi</th>
              <th>Tạo lúc</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(versions.data ?? []).map(version => {
              const status = versionStatus(version.status);
              return (
                <tr key={version.id} data-testid="version-row">
                  <td>
                    <b>v{version.version}</b>
                  </td>
                  <td>
                    <Tag tone={status.tone}>{status.label}</Tag>
                  </td>
                  <td>{version.createdBy ?? '—'}</td>
                  <td>{formatDateTime(version.createdAt)}</td>
                  <td>
                    <div className="row nowrap">
                      <Link className="button chip" to={`/workflow/builder/versions/${version.id}`}>
                        Mở
                      </Link>
                      {version.status !== 'draft' && (
                        <button
                          type="button"
                          className="chip"
                          disabled={draft.isPending}
                          onClick={() => draft.mutate(version.id)}
                        >
                          Sao chép
                        </button>
                      )}
                      {version.status === 'published' &&
                        (retiring === version.id ? (
                          <>
                            <button
                              type="button"
                              className="chip danger"
                              disabled={retire.isPending}
                              onClick={() => retire.mutate(version.id)}
                            >
                              Xác nhận ngừng
                            </button>
                            <button
                              type="button"
                              className="chip"
                              onClick={() => setRetiring(undefined)}
                            >
                              Hủy
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="chip"
                            onClick={() => setRetiring(version.id)}
                          >
                            Ngừng
                          </button>
                        ))}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}
