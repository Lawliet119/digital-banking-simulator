import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { call, callWithMeta, type Schemas } from '../../api/client';
import { ApiProblem } from '../../api/problem';
import { useApi } from '../../auth/AuthProvider';
import { ErrorBanner } from '../../components/ErrorBanner';
import { Field } from '../../components/Field';
import { Icon } from '../../components/Icon';
import { PageHead } from '../../components/ui';
import { accountNumberError, cleanAccountNumber } from '../../lib/account-number';
import { cashTotal } from '../../lib/cash-count';
import { formatDateTime } from '../../lib/dates';
import { beginAttempt, settleAttempt } from '../../lib/idempotency';
import { formatVnd, parseVndInput } from '../../lib/money';
import {
  buildStartInput,
  idNumberError,
  missingRequired,
  needsAllowance,
  staffFilterOf,
  visibleFields,
} from '../../lib/workflow';
import { CashCount } from './CashCount';
import { FileInput } from './FileInput';
import { optionLabel, patternLabel } from './labels';

type StartField = Schemas['StartFieldDto'];
type AccountContext = Schemas['AccountContextDto'];

/** The choices of a `fraud_flag` or `graph_alert` field: what the typed account actually has. */
function referenceOptions(field: StartField, context: AccountContext | undefined) {
  if (field.type === 'fraud_flag')
    return (context?.fraudFlags ?? []).map(flag => ({
      value: flag.id,
      label: `${flag.riskLevel} · ${formatDateTime(flag.createdAt)} · ${flag.id.slice(0, 8)}`,
    }));
  return (context?.graphAlerts ?? []).map(alert => ({
    value: alert.id,
    label: `${patternLabel(alert.pattern)} · ${formatDateTime(alert.detectedAt)} · #${alert.id}`,
  }));
}

/** A `staff` field: the people the workflow lets me pick (checkers for the approver of a deposit). */
function StaffSelect({
  field,
  value,
  onChange,
}: {
  field: StartField;
  value: string;
  onChange: (value: string) => void;
}) {
  const api = useApi();
  const filter = staffFilterOf(field);
  const people = useQuery({
    queryKey: ['workflow', 'staff', filter?.role, filter?.kind],
    enabled: filter !== undefined,
    queryFn: () =>
      call(
        api.GET('/v1/workflow-staff', {
          params: {
            query: { role: 'operator', kind: filter?.kind === 'maker' ? 'maker' : 'checker' },
          },
        }),
      ),
  });
  return (
    <div className="field">
      <label htmlFor={`f-${field.key}`}>{field.label}</label>
      <select id={`f-${field.key}`} value={value} onChange={event => onChange(event.target.value)}>
        <option value="">Chọn {optionLabel(filter?.kind ?? '').toLowerCase()}</option>
        {(people.data ?? []).map(person => (
          <option key={person.userId} value={person.userId}>
            {person.email}
          </option>
        ))}
      </select>
    </div>
  );
}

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
  const [touched, setTouched] = useState(false);
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [error, setError] = useState<unknown>();

  const workflow = startable.data?.find(item => item.key === key);
  const fields = workflow?.fields ?? [];
  // A link from another staff screen may name the account; what is typed afterwards wins.
  const values: Record<string, string> = { ...edited };
  for (const field of fields) {
    const given = query.get(field.key);
    if (field.type === 'account_number' && given && !(field.key in edited))
      values[field.key] = given;
  }
  const accountKey = fields.find(field => field.type === 'account_number')?.key;
  const typedAccount = accountKey ? cleanAccountNumber(values[accountKey] ?? '') : '';
  const allowance = useQuery({
    queryKey: ['workflow', 'deposit-allowance', typedAccount],
    enabled: needsAllowance(fields) && /^[0-9]{12}$/.test(typedAccount),
    queryFn: () =>
      call(
        api.GET('/v1/workflow-deposit-allowance', {
          params: { query: { accountNumber: typedAccount } },
        }),
      ),
  });
  const remaining = allowance.data?.remaining;
  const context = useQuery({
    queryKey: ['workflow', 'account-context', typedAccount],
    enabled: /^[0-9]{12}$/.test(typedAccount) && accountNumberError(typedAccount) === undefined,
    queryFn: () =>
      call(
        api.GET('/v1/workflow-account-context', {
          params: { query: { accountNumber: typedAccount } },
        }),
      ),
  });
  const shown = visibleFields(fields, values, remaining);
  const missing = missingRequired(fields, values, remaining);
  const attempt = `workflow-start:${key}`;

  function set(name: string, value: string) {
    setValues(current => {
      const next = { ...current, [name]: value };
      // A flag or an alert belongs to one account: another number empties the choice.
      if (name === accountKey)
        for (const field of fields)
          if (field.type === 'fraud_flag' || field.type === 'graph_alert') delete next[field.key];
      return next;
    });
  }

  /** The amount a cash count has to add up to, once it is typed as a number. */
  function expectedOf(field: StartField): bigint | undefined {
    const amount = parseVndInput(values[field.matches ?? ''] ?? '');
    return amount === null ? undefined : BigInt(amount);
  }
  const miscounted = shown.some(field => {
    const value = values[field.key] ?? '';
    const expected = field.type === 'cash_count' ? expectedOf(field) : undefined;
    return value !== '' && expected !== undefined && cashTotal(value) !== expected;
  });

  function problemOf(field: StartField): string | undefined {
    const value = values[field.key] ?? '';
    if (field.type === 'money' && value && parseVndInput(value) === null)
      return 'Số tiền không hợp lệ';
    if (field.type === 'account_number') return accountNumberError(cleanAccountNumber(value));
    if (field.type === 'id_number' && idNumberError(value)) return idNumberError(value);
    if (touched && missing.includes(field.key)) return 'Bắt buộc';
    return undefined;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setTouched(true);
    const blocked =
      miscounted ||
      missing.length > 0 ||
      shown.some(field => {
        const value = values[field.key] ?? '';
        if (field.type === 'money') return value !== '' && parseVndInput(value) === null;
        if (field.type === 'id_number') return idNumberError(value) !== undefined;
        if (field.type === 'account_number')
          return value !== '' && accountNumberError(cleanAccountNumber(value)) !== undefined;
        return false;
      });
    if (blocked || !workflow) return;
    const idempotencyKey = beginAttempt(attempt);
    setSending(true);
    setError(undefined);
    let status: number | undefined;
    try {
      const { data } = await callWithMeta(
        api.POST('/v1/workflows/{key}/start', {
          params: { path: { key }, header: { 'Idempotency-Key': idempotencyKey } },
          body: { input: buildStartInput(fields, values, remaining) },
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
            {shown.map(field => {
              const value = values[field.key] ?? '';
              if (field.type === 'staff')
                return (
                  <StaffSelect
                    key={field.key}
                    field={field}
                    value={value}
                    onChange={next => set(field.key, next)}
                  />
                );
              if (field.type === 'cash_count')
                return (
                  <CashCount
                    key={field.key}
                    label={field.label}
                    value={value}
                    expected={expectedOf(field)}
                    error={problemOf(field)}
                    onChange={next => set(field.key, next)}
                  />
                );
              if (field.type === 'file')
                return (
                  <FileInput
                    key={field.key}
                    label={field.label}
                    error={problemOf(field)}
                    onChange={next => set(field.key, next)}
                    onBusy={busy => setUploading(count => count + (busy ? 1 : -1))}
                  />
                );
              if (['select', 'fraud_flag', 'graph_alert'].includes(field.type))
                return (
                  <div className="field" key={field.key}>
                    <label htmlFor={`f-${field.key}`}>{field.label}</label>
                    <select
                      id={`f-${field.key}`}
                      value={value}
                      aria-invalid={problemOf(field) ? true : undefined}
                      onChange={event => set(field.key, event.target.value)}
                    >
                      <option value="">Chọn</option>
                      {(field.type === 'select'
                        ? (field.options ?? []).map(option => ({
                            value: option,
                            label: optionLabel(option),
                          }))
                        : referenceOptions(field, context.data)
                      ).map(option => (
                        <option key={option.value} value={option.value}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                    {problemOf(field) && <small className="field-error">{problemOf(field)}</small>}
                  </div>
                );
              const money = field.type === 'money';
              const parsed = money ? parseVndInput(value) : null;
              return (
                <Field
                  key={field.key}
                  label={field.label}
                  value={value}
                  type={field.type === 'email' ? 'email' : 'text'}
                  inputMode={
                    money || ['account_number', 'id_number'].includes(field.type)
                      ? 'numeric'
                      : undefined
                  }
                  autoComplete="off"
                  className={
                    money || ['account_number', 'id_number'].includes(field.type)
                      ? 'mono'
                      : undefined
                  }
                  hint={
                    parsed
                      ? formatVnd(parsed)
                      : field.key === accountKey
                        ? (context.data?.ownerName ?? undefined)
                        : undefined
                  }
                  error={problemOf(field)}
                  onChange={event => set(field.key, event.target.value)}
                />
              );
            })}
          </div>
          <div className="flow-actions">
            <button
              type="button"
              className="secondary"
              onClick={() => void navigate('/workflow/start')}
            >
              Hủy
            </button>
            <button type="submit" disabled={sending || uploading > 0 || miscounted}>
              <Icon name="play" size={16} /> Bắt đầu
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
