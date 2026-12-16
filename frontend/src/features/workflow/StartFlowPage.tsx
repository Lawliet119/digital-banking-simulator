import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { instanceStatus } from '../../lib/workflow';

/** `/workflow/start`: the workflows I may start, and the runs I started. */
export function StartFlowPage() {
  const api = useApi();
  const navigate = useNavigate();
  const startable = useQuery({
    queryKey: ['workflow', 'startable'],
    queryFn: () => call(api.GET('/v1/workflows/startable')),
  });
  const runs = useQuery({
    queryKey: ['workflow', 'instances'],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () => call(api.GET('/v1/workflow-instances')),
  });
  const mine = (runs.data ?? []).filter(run => run.startedByMe);

  return (
    <>
      <PageHead title="Start Flow">
        <button
          type="button"
          className="chip"
          onClick={() => void Promise.all([startable.refetch(), runs.refetch()])}
        >
          <Icon name="arrow" size={16} /> Làm mới
        </button>
      </PageHead>
      <ErrorBanner error={startable.error ?? runs.error} />
      <section className="cards" aria-label="Workflow">
        {(startable.data ?? []).map(workflow => (
          <Link
            key={workflow.key}
            to={`/workflow/start/${workflow.key}`}
            className="card flow-card"
            data-testid="flow-card"
          >
            <span className="flow-card-head">
              <b>{workflow.name}</b>
              <span className="flow-version">v{workflow.version}</span>
            </span>
            <span className="button">
              <Icon name="play" size={16} /> Bắt đầu
            </span>
          </Link>
        ))}
      </section>
      <h2>Lượt đã chạy</h2>
      <section className="panel scroll">
        {mine.length === 0 ? (
          <p className="empty">Chưa có lượt nào.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Mã</th>
                <th>Trạng thái</th>
                <th>Bắt đầu lúc</th>
              </tr>
            </thead>
            <tbody>
              {mine.map(run => {
                const status = instanceStatus(run.status);
                return (
                  <tr
                    key={run.id}
                    className="click"
                    data-testid="run-row"
                    tabIndex={0}
                    onClick={() => void navigate(`/workflow/runs/${run.id}`)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') void navigate(`/workflow/runs/${run.id}`);
                    }}
                  >
                    <td>
                      <b>{run.workflowName}</b>
                    </td>
                    <td className="mono">{run.id.slice(0, 8).toUpperCase()}</td>
                    <td>
                      <Tag tone={status.tone}>{status.label}</Tag>
                    </td>
                    <td>{formatDateTime(run.createdAt)}</td>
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
