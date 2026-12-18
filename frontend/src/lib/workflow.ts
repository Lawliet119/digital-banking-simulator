import type { Schemas } from '../api/client';
import { optionLabel } from '../features/workflow/labels';
import { cleanAccountNumber } from './account-number';
import { formatVnd } from './money';
import type { Tone } from '../components/ui';

type Field = Schemas['StartFieldDto'];

/** The shape the server gives `requiredIf` and `staffFilter` (the OpenAPI document types them as open objects). */
export interface RequiredIf {
  field: string;
  op: string;
  value: string;
  /** `value` is the whole approval threshold; the real bound is what the typed account has left today. */
  perAccount?: boolean;
}
export interface StaffFilter {
  role: string;
  kind: string;
}

export const requiredIfOf = (field: Field): RequiredIf | undefined =>
  field.requiredIf as RequiredIf | undefined;
export const staffFilterOf = (field: Field): StaffFilter | undefined =>
  field.staffFilter as StaffFilter | undefined;
type InstanceStatus = Schemas['InstanceSummaryDto']['status'];

/** A money field → whole đồng without the dots and spaces a person types as thousand separators. */
export function stripMoney(input: string): string {
  return input.replace(/[.\s]/g, '');
}

/** The value of a field as the server compares it: money without separators, the rest as typed. */
function normalised(field: Field | undefined, value: string): string {
  if (field?.type === 'id_number') return value.replace(/\s/g, '');
  return field?.type === 'money' ? stripMoney(value) : value.trim();
}

/** What is wrong with a citizen id as typed so far; nothing while it is empty. */
export function idNumberError(value: string): string | undefined {
  const digits = value.replace(/\s/g, '');
  return digits === '' || /^[0-9]{12}$/.test(digits) ? undefined : 'CCCD gồm 12 chữ số';
}

export const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** What is wrong with a picked file before it is sent; the server checks the bytes again. */
export function fileError(file: { size: number }): string | undefined {
  if (file.size === 0) return 'Tệp rỗng';
  return file.size > MAX_FILE_BYTES ? 'Tệp tối đa 5 MB' : undefined;
}

/** A value of a run as the run and task screens show it. */
export function fieldDisplay(field: { type: string; value: string }): string {
  if (field.type === 'money') return formatVnd(field.value);
  if (field.type === 'select') return optionLabel(field.value) || '–';
  return field.value || '–';
}

/** Whether the step still wants a note before this decision can be sent. */
export function noteMissing(
  task: { requireNote: boolean; requireApproveNote: boolean },
  decision: 'approved' | 'rejected',
  note: string,
): boolean {
  if (note.trim() !== '') return false;
  return task.requireNote || (decision === 'approved' && task.requireApproveNote);
}

const DIGITS = /^[0-9]+$/;

/** `requiredIf` of a field against what is typed so far; the same rule as the server (`>` is BigInt). */
function ruleHolds(rule: RequiredIf, fields: Field[], values: Values, remaining?: string): boolean {
  const source = fields.find(field => field.key === rule.field);
  const have = normalised(source, values[rule.field] ?? '');
  if (have === '') return false;
  const want = rule.perAccount && remaining !== undefined ? remaining : rule.value;
  if (rule.op === '>') return DIGITS.test(have) && DIGITS.test(want) && BigInt(have) > BigInt(want);
  return rule.op === '==' ? have === want : have !== want;
}

/** Whether the form has to ask what the typed account may still receive today. */
export function needsAllowance(fields: Field[]): boolean {
  return fields.some(field => requiredIfOf(field)?.perAccount === true);
}

type Values = Record<string, string>;

/** A field with a `requiredIf` shows only while the rule holds (the kind of an operator, the approver above the threshold). */
export function visibleFields(fields: Field[], values: Values, remaining?: string): Field[] {
  return fields.filter(field => {
    const rule = requiredIfOf(field);
    return !rule || ruleHolds(rule, fields, values, remaining);
  });
}

/** The keys of the visible required fields that are still empty. */
export function missingRequired(fields: Field[], values: Values, remaining?: string): string[] {
  return visibleFields(fields, values, remaining)
    .filter(field => field.required || field.requiredIf)
    .filter(field => normalised(field, values[field.key] ?? '') === '')
    .map(field => field.key);
}

/** The body of the start request: visible fields only, empty ones left out, money and account number cleaned. */
export function buildStartInput(fields: Field[], values: Values, remaining?: string): Values {
  const input: Values = {};
  for (const field of visibleFields(fields, values, remaining)) {
    const raw = values[field.key] ?? '';
    const value =
      field.type === 'account_number' ? cleanAccountNumber(raw) : normalised(field, raw);
    if (value !== '') input[field.key] = value;
  }
  return input;
}

interface Status {
  label: string;
  tone: Tone;
}

const INSTANCE: Record<InstanceStatus, Status> = {
  RUNNING: { label: 'Đang chạy', tone: 'info' },
  WAITING: { label: 'Đang chờ duyệt', tone: 'warn' },
  COMPLETED: { label: 'Hoàn tất', tone: 'ok' },
  REJECTED: { label: 'Từ chối', tone: 'bad' },
  FAILED: { label: 'Lỗi', tone: 'bad' },
};

export function instanceStatus(status: InstanceStatus): Status {
  return INSTANCE[status];
}

export function taskStatus(task: {
  status: 'OPEN' | 'DONE';
  decision: string | null;
  fillsFields?: boolean;
}): Status {
  // A step that fills fields is work to do, not an approval.
  if (task.status === 'OPEN')
    return { label: task.fillsFields ? 'Chờ xử lý' : 'Chờ duyệt', tone: 'warn' };
  return task.decision === 'approved'
    ? { label: task.fillsFields ? 'Hoàn tất' : 'Đã duyệt', tone: 'ok' }
    : { label: 'Từ chối', tone: 'bad' };
}

const OUTCOME: Record<string, string> = {
  next: '',
  true: 'Đúng',
  false: 'Sai',
  success: 'Thành công',
  failure: 'Lỗi',
  waiting: 'Chờ người duyệt',
  approved: 'Đã duyệt',
  rejected: 'Từ chối',
  completed: 'Hoàn tất',
  failed: 'Lỗi',
};

/** What a step ended with, in words; an outcome of a newer version of the server stays as it is. */
export function outcomeLabel(outcome: string): string {
  return outcome in OUTCOME ? OUTCOME[outcome]! : outcome;
}
