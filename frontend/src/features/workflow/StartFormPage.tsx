import type { FormEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead } from '../../components/ui';
import { TaskShell } from './TaskLayout';
import { useStartRun } from './useStartRun';
import { WorkflowFields } from './WorkflowFields';

/** `/workflow/start/:key`: the start form built from the fields the published version declares. */
export function StartFormPage() {
  const { key = '' } = useParams();
  const navigate = useNavigate();
  const [query] = useSearchParams();
  // A link from another staff screen may name the account; what is typed afterwards wins.
  const { startable, workflow, form, set, submit, sending, error } = useStartRun(key, fields =>
    Object.fromEntries(
      fields
        .filter(field => field.type === 'account_number' && query.get(field.key))
        .map(field => [field.key, query.get(field.key) ?? '']),
    ),
  );

  async function send(event: FormEvent) {
    event.preventDefault();
    const run = await submit();
    if (run) void navigate(`/workflow/runs/${run.instanceId}`);
  }

  if (startable.isSuccess && !workflow) {
    return (
      <>
        <PageHead title="Start Flow" />
        <section className="panel" role="alert">
          Không có workflow này.
        </section>
      </>
    );
  }

  return (
    <TaskShell
      back={{ to: '/workflow/start', label: 'Quay lại' }}
      title={workflow?.name ?? 'Start Flow'}
      meta={workflow && <span className="flow-version">v{workflow.version}</span>}
      onSubmit={event => void send(event)}
      actions={
        workflow && (
          <>
            <button
              type="button"
              className="secondary"
              onClick={() => void navigate('/workflow/start')}
            >
              Hủy
            </button>
            <button type="submit" disabled={sending || form.uploading || form.miscounted}>
              <Icon name="play" size={16} /> Bắt đầu
            </button>
          </>
        )
      }
    >
      <ErrorBanner error={error} />
      {workflow && <WorkflowFields form={form} title="Thông tin yêu cầu" onChange={set} />}
    </TaskShell>
  );
}
