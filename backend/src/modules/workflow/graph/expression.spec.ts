import { evaluateGuard, ExpressionError, refsIn, resolveRef, type Scope } from './expression';

const scope = (amount: string, threshold = '100000000'): Scope => ({
  input: { amount, name: 'Huy' },
  limits: { depositApprovalThreshold: threshold },
  actor: 'user-1',
});
const guard = (
  op: '>' | '>=' | '<' | '<=' | '==' | '!=',
  left = '{{amount}}',
  right = '{{limits.depositApprovalThreshold}}',
) => ({
  left,
  op,
  right,
});

describe('workflow expressions', () => {
  it('TC-WF-20 resolves a constant, an input, a system limit and the actor', () => {
    expect(resolveRef('hằng', scope('1'))).toBe('hằng');
    expect(resolveRef('{{amount}}', scope('250'))).toBe('250');
    expect(resolveRef('{{limits.depositApprovalThreshold}}', scope('1'))).toBe('100000000');
    expect(resolveRef('{{actor}}', scope('1'))).toBe('user-1');
  });

  it('TC-WF-21 refuses a reference to something the workflow does not have', () => {
    expect(() => resolveRef('{{nope}}', scope('1'))).toThrow(ExpressionError);
    expect(() => resolveRef('{{__proto__}}', scope('1'))).toThrow(
      expect.objectContaining({ code: 'UNKNOWN_REF' }),
    );
    expect(() => resolveRef('{{constructor}}', scope('1'))).toThrow(ExpressionError);
  });

  it('TC-WF-22 sends exactly the threshold down the false branch and one more over it', () => {
    expect(evaluateGuard(guard('>'), scope('100000000'))).toBe(false);
    expect(evaluateGuard(guard('>'), scope('100000001'))).toBe(true);
    expect(evaluateGuard(guard('>='), scope('100000000'))).toBe(true);
    expect(evaluateGuard(guard('<'), scope('99999999'))).toBe(true);
    expect(evaluateGuard(guard('<='), scope('100000001'))).toBe(false);
  });

  it('TC-WF-23 compares money as integers, not as floating point', () => {
    const big = (left: string, right: string) => evaluateGuard(guard('>', left, right), scope('0'));
    expect(big('9007199254740993', '9007199254740992')).toBe(true);
    expect(big('99999999999999999', '99999999999999998')).toBe(true);
  });

  it('TC-WF-24 refuses an ordering on something that is not a whole number', () => {
    expect(() => evaluateGuard(guard('>', 'abc', '1'), scope('0'))).toThrow(
      expect.objectContaining({ code: 'GUARD_NOT_NUMERIC' }),
    );
  });

  it('TC-WF-25 compares plain text for equality', () => {
    expect(evaluateGuard(guard('==', '{{name}}', 'Huy'), scope('0'))).toBe(true);
    expect(evaluateGuard(guard('!=', '{{name}}', 'Huy'), scope('0'))).toBe(false);
  });

  it('TC-WF-26 lists the references in a value', () => {
    expect(refsIn('{{a}} và {{limits.depositApprovalThreshold}}')).toEqual([
      'a',
      'limits.depositApprovalThreshold',
    ]);
    expect(refsIn('không có')).toEqual([]);
  });
});
