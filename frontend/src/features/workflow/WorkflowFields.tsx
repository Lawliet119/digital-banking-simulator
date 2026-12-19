import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { call, type Schemas } from '../../api/client';
import { useApi } from '../../auth/AuthProvider';
import { Field } from '../../components/Field';
import { accountNumberError, cleanAccountNumber } from '../../lib/account-number';
import { cashTotal } from '../../lib/cash-count';
import { formatDateTime } from '../../lib/dates';
import { formSections } from '../../lib/form-sections';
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
import { Section } from './TaskLayout';

type StartField = Schemas['StartFieldDto'];
type AccountContext = Schemas['AccountContextDto'];
type Values = Record<string, string>;

/**
 * The state of a form of a workflow: the one that starts a run, or the one of a step. `known` is what was
 * filled before this form (read only there), `account` the account number the run already names.
 */
export function useWorkflowForm(
  fields: StartField[],
  typed: Values,
  { known = {}, account = '' }: { known?: Values; account?: string } = {},
) {
  const api = useApi();
  const [touched, setTouched] = useState(false);
  const [uploading, setUploading] = useState(0);
  const values: Values = { ...known, ...typed };
  const accountKey = fields.find(field => field.type === 'account_number')?.key;
  const typedAccount = accountKey ? cleanAccountNumber(values[accountKey] ?? '') : account;
  const whole = /^[0-9]{12}$/.test(typedAccount);
  const allowance = useQuery({
    queryKey: ['workflow', 'deposit-allowance', typedAccount],
    enabled: needsAllowance(fields) && whole,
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
    enabled: fields.length > 0 && whole && accountNumberError(typedAccount) === undefined,
    queryFn: () =>
      call(
        api.GET('/v1/workflow-account-context', {
          params: { query: { accountNumber: typedAccount } },
        }),
      ),
  });
  const shown = visibleFields(fields, values, remaining);
  const missing = missingRequired(fields, values, remaining);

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

  /** Marks the empty required fields; whether the form may be sent. */
  function check(): boolean {
    setTouched(true);
    return !(
      miscounted ||
      missing.length > 0 ||
      shown.some(field => {
        const value = values[field.key] ?? '';
        if (field.type === 'money') return value !== '' && parseVndInput(value) === null;
        if (field.type === 'id_number') return idNumberError(value) !== undefined;
        if (field.type === 'account_number')
          return value !== '' && accountNumberError(cleanAccountNumber(value)) !== undefined;
        return false;
      })
    );
  }

  return {
    fields,
    shown,
    values,
    accountKey,
    context: context.data,
    miscounted,
    uploading: uploading > 0,
    setUploading,
    expectedOf,
    problemOf,
    check,
    input: () => buildStartInput(fields, values, remaining),
  };
}

/** The choices of a `fraud_flag` or `graph_alert` field: what the account actually has. */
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

/** The inputs of a form under their headings, `title` for the fields that name none; `extra` closes it. */
export function WorkflowFields({
  form,
  title,
  extra,
  onChange,
}: {
  form: ReturnType<typeof useWorkflowForm>;
  title: string;
  extra?: ReactNode;
  onChange: (key: string, value: string) => void;
}) {
  const groups = formSections(form.fields, form.shown, title);
  if (extra && groups.length === 0) groups.push({ title, fields: [] });
  return (
    <>
      {groups.map((group, index) => (
        <Section key={group.title} title={group.title}>
          {group.fields.map(field => (
            <div
              key={field.key}
              className={field.required || field.requiredIf ? 'tf-cell tf-required' : 'tf-cell'}
            >
              <FieldInput form={form} field={field} onChange={onChange} />
            </div>
          ))}
          {index === groups.length - 1 && extra}
        </Section>
      ))}
    </>
  );
}

/** The input of one field, by its type. */
function FieldInput({
  form,
  field,
  onChange,
}: {
  form: ReturnType<typeof useWorkflowForm>;
  field: StartField;
  onChange: (key: string, value: string) => void;
}) {
  const { values, context, accountKey, problemOf } = form;
  const value = values[field.key] ?? '';
  if (field.type === 'staff')
    return <StaffSelect field={field} value={value} onChange={next => onChange(field.key, next)} />;
  if (field.type === 'cash_count')
    return (
      <CashCount
        label={field.label}
        value={value}
        expected={form.expectedOf(field)}
        error={problemOf(field)}
        onChange={next => onChange(field.key, next)}
      />
    );
  if (field.type === 'file')
    return (
      <FileInput
        label={field.label}
        error={problemOf(field)}
        onChange={next => onChange(field.key, next)}
        onBusy={busy => form.setUploading(count => count + (busy ? 1 : -1))}
      />
    );
  if (['select', 'fraud_flag', 'graph_alert'].includes(field.type)) {
    const options =
      field.type === 'select'
        ? (field.options ?? []).map(option => ({ value: option, label: optionLabel(option) }))
        : referenceOptions(field, context);
    // A flag or an alert filled in by another screen may be older than the list the account context returns.
    if (value && context && !options.some(option => option.value === value))
      options.push({ value, label: value.slice(0, 8) });
    return (
      <div className="field">
        <label htmlFor={`f-${field.key}`}>{field.label}</label>
        <select
          id={`f-${field.key}`}
          value={value}
          aria-invalid={problemOf(field) ? true : undefined}
          onChange={event => onChange(field.key, event.target.value)}
        >
          <option value="">Chọn</option>
          {options.map(option => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {problemOf(field) && <small className="field-error">{problemOf(field)}</small>}
      </div>
    );
  }
  const money = field.type === 'money';
  const numeric = money || ['account_number', 'id_number'].includes(field.type);
  const parsed = money ? parseVndInput(value) : null;
  return (
    <Field
      label={field.label}
      value={value}
      type={field.type === 'email' ? 'email' : 'text'}
      inputMode={numeric ? 'numeric' : undefined}
      autoComplete="off"
      className={numeric ? 'mono' : undefined}
      hint={
        parsed
          ? formatVnd(parsed)
          : field.key === accountKey
            ? (context?.ownerName ?? undefined)
            : undefined
      }
      error={problemOf(field)}
      onChange={event => onChange(field.key, event.target.value)}
    />
  );
}
