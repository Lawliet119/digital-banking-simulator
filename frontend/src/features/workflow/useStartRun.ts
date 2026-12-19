import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { call, callWithMeta, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { beginAttempt, settleAttempt } from '../../lib/idempotency';
import { useWorkflowForm } from './WorkflowFields';

type StartField = Schemas['StartFieldDto'];

/**
 * The start form of the workflow `key`: its published fields, what is typed, and sending it. `preset` is what
 * the screen already knows, which anything typed replaces; `attempt` names the retry of one intent.
 */
export function useStartRun(
  key: string,
  preset: (fields: StartField[]) => Record<string, string>,
  attempt = `workflow-start:${key}`,
) {
  const api = useApi();
  const queryClient = useQueryClient();
  const startable = useQuery({
    queryKey: ['workflow', 'startable'],
    queryFn: () => call(api.GET('/v1/workflows/startable')),
  });
  const [edited, setValues] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<unknown>();

  const workflow = startable.data?.find(item => item.key === key);
  const fields = workflow?.fields ?? [];
  const form = useWorkflowForm(fields, { ...preset(fields), ...edited });

  function set(name: string, value: string) {
    setValues(current => {
      const next = { ...current, [name]: value };
      // A flag or an alert belongs to one account: another number empties the choice, the preset one too.
      if (name === form.accountKey)
        for (const field of fields)
          if (field.type === 'fraud_flag' || field.type === 'graph_alert') next[field.key] = '';
      return next;
    });
  }

  /** Sends the form; nothing when it is not complete or was refused (the error is then set). */
  async function submit() {
    if (!form.check() || !workflow) return undefined;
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
      return data;
    } catch (caught) {
      status = caught instanceof ApiProblem ? caught.status : undefined;
      settleAttempt(attempt, status);
      setError(caught);
      // Someone else may have deposited into the account since the form asked.
      void queryClient.invalidateQueries({ queryKey: ['workflow', 'deposit-allowance'] });
      return undefined;
    } finally {
      setSending(false);
    }
  }

  return { startable, workflow, form, set, submit, sending, error: startable.error ?? error };
}
