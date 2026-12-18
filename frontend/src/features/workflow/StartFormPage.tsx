import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { call, callWithMeta } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Icon } from '../../components/Icon';
import { PageHead } from '../../components/ui';
import { beginAttempt, settleAttempt } from '../../lib/idempotency';
import { useWorkflowForm, WorkflowFields } from './WorkflowFields';

/** `/workflow/start/:key`: the start form built from the fields the published version declares. */
export function StartFormPage() {
  const { key = '' } = useParams();
  const api = useApi();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const startable = useQuery({
    queryKey: ['workflow', 'startable'],
    queryFn: () => call(api.GET('/v1/workflows/startable')),
  });
  const [query] = useSearchParams();
  const [edited, setValues] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();

  const workflow = startable.data?.find(item => item.key === key);
  const fields = workflow?.fields ?? [];
  // A link from another staff screen may name the account; what is typed afterwards wins.
  const given: Record<string, string> = { ...edited };
  for (const field of fields) {
    const named = query.get(field.key);
    if (field.type === 'account_number' && named && !(field.key in edited))
      given[field.key] = named;
  }
  const form = useWorkflowForm(fields, given);
  const attempt = `workflow-start:${key}`;

  function set(name: string, value: string) {
    setValues(current => {
      const next = { ...current, [name]: value };
      // A flag or an alert belongs to one account: another number empties the choice.
      if (name === form.accountKey)
        for (const field of fields)
          if (field.type === 'fraud_flag' || field.type === 'graph_alert') delete next[field.key];
      return next;
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!form.check() || !workflow) return;
    const idempotencyKey = beginAttempt(attempt);
    setSending(true);
    setError(undefined);
    let status: number | undefined;
    try {
      const { data } = await callWithMeta(
        api.POST('/v1/workflows/{key}/start', {
          params: { path: { key }, header: { 'Idempotency-Key': idempotencyKey } },
          body: { input: form.input() },
        }),
      );
      status = 202;
      settleAttempt(attempt, status);
      void navigate(`/workflow/runs/${data.instanceId}`);
    } catch (caught) {
      status = caught instanceof ApiProblem ? caught.status : undefined;
      settleAttempt(attempt, status);
      setError(caught);
      // Someone else may have deposited into the account since the form asked.
      void queryClient.invalidateQueries({ queryKey: ['workflow', 'deposit-allowance'] });
    } finally {
      setSending(false);
    }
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
    <div className="flow-page">
      <header className="flow-head">
        <Link to="/workflow/start" className="flow-back" aria-label="Quay lại">
          <Icon name="chevron-left" size={22} />
        </Link>
        <h1>{workflow?.name ?? 'Start Flow'}</h1>
        {workflow && <span className="flow-version">v{workflow.version}</span>}
      </header>
      <ErrorBanner error={startable.error ?? error} />
      {workflow && (
        <form className="flow-form" onSubmit={event => void submit(event)} noValidate>
          <div className="panel flow-fields">
            <WorkflowFields form={form} onChange={set} />
          </div>
          <div className="flow-actions">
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
          </div>
        </form>
      )}
    </div>
  );
}
