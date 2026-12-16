import { describe, expect, it } from 'vitest';
import { ApiProblem, describeError, describeProblem, formatWait, toProblem } from './problem';

function response(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

describe('toProblem', () => {
  it('reads errorCode, detail, correlationId and Retry-After', () => {
    const problem = toProblem(response(429, { 'Retry-After': '17' }), {
      status: 429,
      errorCode: 'RATE_LIMITED',
      detail: 'Too many requests',
      correlationId: 'c-1',
    });
    expect(problem).toMatchObject({
      status: 429,
      errorCode: 'RATE_LIMITED',
      detail: 'Too many requests',
      correlationId: 'c-1',
      retryAfterSeconds: 17,
    });
  });

  it('falls back to the X-Correlation-Id header and survives a body that is not JSON', () => {
    const problem = toProblem(response(502, { 'X-Correlation-Id': 'c-2' }), undefined);
    expect(problem).toMatchObject({ status: 502, errorCode: undefined, correlationId: 'c-2' });
  });

  it('keeps the per-field messages of a 400', () => {
    const problem = toProblem(response(400), { errors: ['limit must be 1..50', 3] });
    expect(problem.errors).toEqual(['limit must be 1..50']);
  });
});

describe('describeProblem', () => {
  it('gives the Vietnamese sentence of a known code', () => {
    expect(describeProblem(new ApiProblem(422, 'INSUFFICIENT_FUNDS', 'x', 'c'))).toBe(
      'Số dư không đủ.',
    );
    expect(describeProblem(new ApiProblem(409, 'FLAG_ALREADY_REVIEWED', 'x', 'c'))).toBe(
      'Cờ này đã được review.',
    );
  });

  it('adds the wait of a 429', () => {
    expect(describeProblem(new ApiProblem(429, 'RATE_LIMITED', 'x', 'c', 30))).toContain('30 giây');
  });

  it('gives a generic sentence with the trace id for an unknown code', () => {
    const text = describeProblem(new ApiProblem(500, 'SOMETHING_NEW', 'boom', 'trace-9'));
    expect(text).toContain('HTTP 500');
    expect(text).toContain('trace-9');
    expect(text).not.toContain('boom');
  });

  it('says "not found" for a 404 without a code', () => {
    expect(describeProblem(new ApiProblem(404, undefined, undefined, undefined))).toBe(
      'Không tìm thấy.',
    );
  });

  it('describes a network failure', () => {
    expect(describeError(new TypeError('Failed to fetch'))).toContain('Không kết nối');
  });
});

describe('transaction PIN problems (ADR-18)', () => {
  it('reads attemptsLeft and the lock time from the body', () => {
    const wrong = toProblem(response(422), {
      errorCode: 'TRANSACTION_PIN_INVALID',
      attemptsLeft: 3,
    });
    expect(wrong.attemptsLeft).toBe(3);
    const locked = toProblem(response(422), {
      errorCode: 'TRANSACTION_PIN_LOCKED',
      retryAfterSeconds: 892,
    });
    expect(locked.lockedForSeconds).toBe(892);
  });

  it('says how many tries are left and that no money moved', () => {
    const wrong = new ApiProblem(
      422,
      'TRANSACTION_PIN_INVALID',
      'x',
      'c',
      undefined,
      [],
      undefined,
      undefined,
      2,
    );
    expect(describeProblem(wrong)).toBe('Mã PIN không đúng. Bạn còn 2 lần thử. Tiền chưa bị trừ.');
    const unknown = new ApiProblem(422, 'TRANSACTION_PIN_INVALID', 'x', 'c');
    expect(describeProblem(unknown)).toBe('Mã PIN không đúng. Tiền chưa bị trừ.');
  });

  it('says how long a lock lasts', () => {
    const locked = new ApiProblem(
      422,
      'TRANSACTION_PIN_LOCKED',
      'x',
      'c',
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      892,
    );
    expect(describeProblem(locked)).toContain('14 phút 52 giây');
    expect(describeProblem(locked)).toContain('Tiền chưa bị trừ');
  });

  it('formats a wait', () => {
    expect(formatWait(45)).toBe('45 giây');
    expect(formatWait(900)).toBe('15 phút');
    expect(formatWait(892)).toBe('14 phút 52 giây');
    expect(formatWait(0)).toBe('1 giây');
  });
});

describe('workflow builder problems', () => {
  const problem = (status: number, body: unknown) =>
    toProblem(new Response(null, { status }), body);

  it('keeps the issues of a graph that cannot be published, with their node', () => {
    const raised = problem(422, {
      errorCode: 'WORKFLOW_VALIDATION_FAILED',
      issues: [
        { code: 'MISSING_EDGE', nodeId: 'big', message: 'big needs an edge' },
        { code: 'NO_START', message: 'needs a Start' },
        'junk',
      ],
    });
    expect(raised.issues).toEqual([{ code: 'MISSING_EDGE', nodeId: 'big' }, { code: 'NO_START' }]);
    expect(problem(500, {}).issues).toEqual([]);
  });

  it.each([
    [422, 'WORKFLOW_VALIDATION_FAILED', 'Workflow chưa hợp lệ.'],
    [409, 'WORKFLOW_VERSION_LOCKED', 'Phiên bản này đã bị thay đổi ở nơi khác. Hãy tải lại trang.'],
    [409, 'WORKFLOW_KEY_TAKEN', 'Mã workflow này đã tồn tại.'],
  ])('%i %s has its own sentence', (status, errorCode, sentence) => {
    expect(describeProblem(problem(status, { errorCode }))).toBe(sentence);
  });

  it.each([
    ['ACCOUNT_ALREADY_LOCKED', 'Tài khoản này đang bị khóa.'],
    ['ACCOUNT_NOT_UNDER_REVIEW', 'Tài khoản này không còn do lượt xem xét này giữ.'],
    ['HUMAN_DECISION_REQUIRED', 'Bước khóa này không khớp với quyết định của checker.'],
  ])('a FAILED run with %s has its own sentence', (errorCode, sentence) => {
    expect(describeProblem(problem(422, { errorCode }))).toBe(sentence);
  });

  it('a body that is too large is said as such', () => {
    expect(describeProblem(problem(413, {}))).toBe('Dữ liệu gửi lên quá lớn.');
  });
});
