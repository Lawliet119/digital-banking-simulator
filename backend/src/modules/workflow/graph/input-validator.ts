import { resolveRef } from './expression';
import type { StaffFilter, StartField } from './graph.types';

export interface InputIssue {
  field: string;
  code: string;
}
export type InputResult =
  { ok: true; input: Record<string, string> } | { ok: false; issues: InputIssue[] };

export interface InputContext {
  /** Whether a user is an operator of the filter's kind; asked for every `staff` field. */
  staffLookup: (userId: string, filter: StaffFilter) => Promise<boolean>;
  starterId: string;
  limits: { depositApprovalThreshold: string; depositApprovalRemaining?: string };
}

const MONEY = /^[1-9][0-9]{0,17}$/;
const ACCOUNT = /^[0-9]{12}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

type Clean = { value: string } | { code: string };

async function clean(field: StartField, raw: unknown, ctx: InputContext): Promise<Clean> {
  if (typeof raw !== 'string') return { code: 'INVALID_TYPE' };
  switch (field.type) {
    case 'text': {
      const text = raw.normalize('NFC').trim();
      if (text.length < 1 || text.length > 200 || CONTROL.test(text))
        return { code: 'INVALID_TEXT' };
      return { value: text };
    }
    case 'email': {
      const email = raw.normalize('NFC').trim().toLowerCase();
      if (email.length > 254 || !EMAIL.test(email)) return { code: 'INVALID_EMAIL' };
      return { value: email };
    }
    case 'money':
      return MONEY.test(raw) ? { value: raw } : { code: 'INVALID_MONEY' };
    case 'account_number': {
      const digits = raw.replace(/\s+/g, '');
      return ACCOUNT.test(digits) ? { value: digits } : { code: 'INVALID_ACCOUNT_NUMBER' };
    }
    case 'select':
      return field.options?.includes(raw) ? { value: raw } : { code: 'INVALID_OPTION' };
    case 'staff': {
      if (!UUID.test(raw)) return { code: 'INVALID_STAFF' };
      const id = raw.toLowerCase();
      if (id === ctx.starterId.toLowerCase()) return { code: 'SELF_ASSIGN' };
      if (!field.staffFilter || !(await ctx.staffLookup(id, field.staffFilter))) {
        return { code: 'STAFF_NOT_ALLOWED' };
      }
      return { value: id };
    }
  }
}

function isRequired(field: StartField, values: Record<string, string>, ctx: InputContext): boolean {
  if (field.required) return true;
  const rule = field.requiredIf;
  if (!rule) return false;
  const have = Object.prototype.hasOwnProperty.call(values, rule.field)
    ? values[rule.field]
    : undefined;
  if (have === undefined) return false;
  const want = resolveRef(rule.value, { input: values, limits: ctx.limits, actor: ctx.starterId });
  if (rule.op === '>')
    return /^[0-9]+$/.test(have) && /^[0-9]+$/.test(want) && BigInt(have) > BigInt(want);
  return rule.op === '==' ? have === want : have !== want;
}

/**
 * Checks what the person typed in a start form against the fields the workflow declares, and returns the
 * normalised values. Nothing undeclared gets through (not `__proto__`, not `constructor`), money is a
 * positive whole number without separators, and `requiredIf` decides which optional fields are needed.
 */
export async function validateStartInput(
  fields: StartField[],
  raw: unknown,
  ctx: InputContext,
): Promise<InputResult> {
  if (raw === null || typeof raw !== 'object' || Object.getPrototypeOf(raw) !== Object.prototype) {
    return { ok: false, issues: [{ field: '', code: 'INVALID_INPUT' }] };
  }
  const issues: InputIssue[] = [];
  const declared = new Set(fields.map(field => field.key));
  for (const key of Object.getOwnPropertyNames(raw)) {
    if (!declared.has(key)) issues.push({ field: key, code: 'UNKNOWN_FIELD' });
  }
  const source = raw as Record<string, unknown>;
  const values: Record<string, string> = {};
  // First pass: the plain fields, so `requiredIf` sees normalised values; `staff` fields wait for the second.
  for (const field of fields.filter(f => f.type !== 'staff')) {
    if (!Object.prototype.hasOwnProperty.call(source, field.key)) continue;
    const result = await clean(field, source[field.key], ctx);
    if ('value' in result) values[field.key] = result.value;
    else issues.push({ field: field.key, code: result.code });
  }
  for (const field of fields.filter(f => f.type === 'staff')) {
    if (!Object.prototype.hasOwnProperty.call(source, field.key)) continue;
    const result = await clean(field, source[field.key], ctx);
    if ('value' in result) values[field.key] = result.value;
    else issues.push({ field: field.key, code: result.code });
  }
  for (const field of fields) {
    const present = Object.prototype.hasOwnProperty.call(values, field.key);
    const attempted = Object.prototype.hasOwnProperty.call(source, field.key);
    if (!present && !attempted && isRequired(field, values, ctx)) {
      issues.push({ field: field.key, code: 'REQUIRED' });
    }
  }
  if (issues.length > 0) return { ok: false, issues };
  // A plain object with the declared keys only, in the order of the form.
  const input: Record<string, string> = {};
  for (const field of fields)
    if (Object.prototype.hasOwnProperty.call(values, field.key))
      input[field.key] = values[field.key];
  return { ok: true, input };
}
