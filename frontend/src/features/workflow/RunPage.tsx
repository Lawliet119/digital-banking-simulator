import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router';
import { call } from '../../api/client';
import { ApiProblem, describeError } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Tag } from '../../components/ui';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { instanceStatus } from '../../lib/workflow';
import { FieldCells } from './FieldCells';
import { RunProgress } from './RunProgress';
import { Section, TaskShell } from './TaskLayout';

const failureText = (code: string) =>
  describeError(new ApiProblem(422, code, undefined, undefined));

/** `/workflow/runs/:id`: what I entered and the steps so far. Polls while the run is not finished. */
export function RunPage() {
  const { id = '' } = useParams();
  const api = useApi();
  const run = useQuery({
    queryKey: ['workflow', 'instance', id],
    refetchInterval: query =>
      query.state.data?.status === 'WAITING' || query.state.data?.status === 'RUNNING'
        ? POLL_INTERVAL_MS
        : false,
    queryFn: () => call(api.GET('/v1/workflow-instances/{id}', { params: { path: { id } } })),
  });
  const data = run.data;
  const status = data ? instanceStatus(data.status) : undefined;

  return (
    <TaskShell
      back={{ to: '/workflow/start', label: 'Quay lại' }}
      title={data?.workflowName ?? 'Lượt chạy'}
      meta={
        <>
          {status && (
            <Tag tone={status.tone} data-testid="run-status">
              {status.label}
            </Tag>
          )}
          <span className="mono muted">{id.slice(0, 8).toUpperCase()}</span>
        </>
      }
      progress={data && <RunProgress steps={data.progress} />}
    >
      <ErrorBanner error={run.error} />
      {data?.errorCode && (
        <p role="alert" className="field-error" data-testid="run-error">
          {failureText(data.errorCode)}
        </p>
      )}
      {data && (
        <Section title="Thông tin yêu cầu">
          <FieldCells fields={data.fields} />
        </Section>
      )}
    </TaskShell>
  );
}
