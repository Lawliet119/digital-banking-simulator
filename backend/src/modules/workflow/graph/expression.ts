import type { GuardConfig } from './graph.types';

/** What a `{{reference}}` can name: a field of the start form, a system limit, or the person acting. */
export interface Scope {
  input: Record<string, string>;
  limits: { depositApprovalThreshold: string; depositApprovalRemaining?: string };
  actor: string;
}

export class ExpressionError extends Error {
  constructor(
    readonly code: 'UNKNOWN_REF' | 'GUARD_NOT_NUMERIC',
    message: string,
  ) {
    super(message);
  }
}

/** What may still be deposited today into the run's account without a checker; the engine fills it in. */
export const REMAINING_REF = 'limits.depositApprovalRemaining';

const REF = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
const WHOLE = /^-?[0-9]+$/;

/** The reference names in a value, in order. */
export function refsIn(value: string): string[] {
  return [...value.matchAll(REF)].map(match => match[1]);
}

function lookup(name: string, scope: Scope): string {
  if (name === 'actor') return scope.actor;
  if (name === 'limits.depositApprovalThreshold') return scope.limits.depositApprovalThreshold;
  // Without an account to measure, the whole threshold is left.
  if (name === REMAINING_REF)
    return scope.limits.depositApprovalRemaining ?? scope.limits.depositApprovalThreshold;
  // Own keys only: `__proto__` and `constructor` are never a field of the form.
  if (Object.prototype.hasOwnProperty.call(scope.input, name)) return scope.input[name];
  throw new ExpressionError('UNKNOWN_REF', `Unknown reference ${name}`);
}

/** A constant stays as it is; every `{{reference}}` is replaced by its value. */
export function resolveRef(value: string, scope: Scope): string {
  return value.replace(REF, (_whole, name: string) => lookup(name, scope));
}

/** Whole numbers compare as `BigInt` (money never goes through a float); anything else compares as text for `==` and `!=` only. */
export function evaluateGuard(config: GuardConfig, scope: Scope): boolean {
  const left = resolveRef(config.left, scope);
  const right = resolveRef(config.right, scope);
  if (config.op === '==' || config.op === '!=') {
    const same =
      WHOLE.test(left) && WHOLE.test(right) ? BigInt(left) === BigInt(right) : left === right;
    return config.op === '==' ? same : !same;
  }
  if (!WHOLE.test(left) || !WHOLE.test(right)) {
    throw new ExpressionError('GUARD_NOT_NUMERIC', 'An ordering needs two whole numbers');
  }
  const a = BigInt(left);
  const b = BigInt(right);
  switch (config.op) {
    case '>':
      return a > b;
    case '>=':
      return a >= b;
    case '<':
      return a < b;
    default:
      return a <= b;
  }
}
