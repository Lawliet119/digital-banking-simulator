import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { call } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead, Tag } from '../../components/ui';
import { formatDateTime } from '../../lib/dates';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { taskStatus } from '../../lib/workflow';

type Tab = 'open' | 'done';

/** `/workflow/tasks`: the tasks given to me, open first, then the ones I decided. */
export function MyTasksPage() {
  const api = useApi();
  const navigate = useNavigate();
  const [tab, setTab] = useState<Tab>('open');
  const [workflow, setWorkflow] = useState('');
  const list = useQuery({
    queryKey: ['workflow', 'tasks', tab],
    refetchInterval: POLL_INTERVAL_MS,
    queryFn: () => call(api.GET('/v1/workflow-tasks', { params: { query: { status: tab } } })),
  });
  const all = list.data ?? [];
  const names = [...new Set(all.map(task => task.workflowName))];
  const items = workflow ? all.filter(task => task.workflowName === workflow) : all;

  return (
    <>
      <PageHead title="My Tasks">
        <button type="button" className="chip" onClick={() => void list.refetch()}>
          <Icon name="arrow" size={16} /> Làm mới
        </button>
      </PageHead>
      <div className="row" role="tablist" aria-label="Task">
        {(['open', 'done'] as const).map(value => (
          <button
            key={value}
            type="button"
            role="tab"
            className="chip"
            aria-pressed={tab === value}
            aria-selected={tab === value}
            onClick={() => {
              setTab(value);
              setWorkflow('');
            }}
          >
            {value === 'open' ? 'Của tôi' : 'Đã xử lý'}
          </button>
        ))}
        {names.length > 1 && (
          <select
            aria-label="Workflow"
            value={workflow}
            onChange={event => setWorkflow(event.target.value)}
          >
            <option value="">Tất cả workflow</option>
            {names.map(name => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        )}
      </div>
      <ErrorBanner error={list.error} />
      <section className="panel scroll">
        {items.length === 0 ? (
          <p className="empty">Không có task.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Workflow</th>
                <th>Bước</th>
                <th>Trạng thái</th>
                <th>Người gửi</th>
                <th>{tab === 'open' ? 'Giao lúc' : 'Xử lý lúc'}</th>
              </tr>
            </thead>
            <tbody>
              {items.map(task => {
                const status = taskStatus(task);
                return (
                  <tr
                    key={task.id}
                    className="click"
                    data-testid="task-row"
                    tabIndex={0}
                    onClick={() => void navigate(`/workflow/tasks/${task.id}`)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') void navigate(`/workflow/tasks/${task.id}`);
                    }}
                  >
                    <td>
                      <b>{task.workflowName}</b>
                      <div className="muted mono">{task.instanceId.slice(0, 8).toUpperCase()}</div>
                    </td>
                    <td>{task.title}</td>
                    <td>
                      <Tag tone={status.tone}>{status.label}</Tag>
                    </td>
                    <td>{task.startedBy ?? 'Khách hàng'}</td>
                    <td>
                      {formatDateTime(
                        tab === 'open' ? task.createdAt : (task.decidedAt ?? task.createdAt),
                      )}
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
