import { useQuery } from '@tanstack/react-query';
import { Fragment } from 'react';
import { Link, useParams } from 'react-router';
import { call } from '../../api/client';
import { ApiProblem, describeError } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { PageHead, Tag } from '../../components/ui';
import { formatVnd } from '../../lib/money';
import { POLL_INTERVAL_MS } from '../../lib/polling';
import { instanceStatus } from '../../lib/workflow';
import { Timeline } from './Timeline';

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
    <>
      <PageHead
        title={
          <span className="row">
            {data?.workflowName ?? 'Lượt chạy'}
            {status && (
              <Tag tone={status.tone} data-testid="run-status">
                {status.label}
              </Tag>
            )}
          </span>
        }
      >
        <span className="mono muted">{id.slice(0, 8).toUpperCase()}</span>
      </PageHead>
      <ErrorBanner error={run.error} />
      {data && (
        <div className="split">
          <section className="panel">
            <h2>Đầu vào</h2>
            <dl className="facts">
              {data.fields.map(field => (
                <Fragment key={field.key}>
                  <dt>{field.label}</dt>
                  <dd className={field.type === 'account_number' ? 'mono' : undefined}>
                    {field.type === 'money' ? formatVnd(field.value) : field.value || '–'}
                  </dd>
                </Fragment>
              ))}
            </dl>
            {data.errorCode && (
              <p role="alert" className="field-error" data-testid="run-error">
                {failureText(data.errorCode)}
              </p>
            )}
          </section>
          <section className="panel">
            <h2>Dòng thời gian</h2>
            <Timeline
              steps={data.steps}
              waitingFor={data.openTask?.assigneeEmail}
              failure={failureText}
            />
          </section>
        </div>
      )}
      <p>
        <Link to="/workflow/start">← Start Flow</Link>
      </p>
    </>
  );
}
