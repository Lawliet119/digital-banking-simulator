import type { ArgumentsHost } from '@nestjs/common';
import { ErrorCode } from '../errors/error-code.enum';
import { TemporarilyBusyError } from '../errors/temporarily-busy.error';
import { PgErrorCode } from '../utils/pg-error.util';
import {
  BUSY_REASON_HEADER,
  ProblemDetailsFilter,
  RETRY_AFTER_SECONDS,
} from './problem-details.filter';

function mockHost() {
  const headers: Record<string, string> = {};
  let statusCode = 0;
  let body: unknown;
  const response = {
    setHeader: (k: string, v: string) => {
      headers[k] = v;
    },
    status: (code: number) => {
      statusCode = code;
      return response;
    },
    type: () => response,
    json: (payload: unknown) => {
      body = payload;
      return response;
    },
  };
  const host = {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({ correlationId: 'corr-503' }),
    }),
  } as unknown as ArgumentsHost;
  return { host, headers, getStatus: () => statusCode, getBody: () => body };
}

describe('BL-459 ProblemDetailsFilter 503 classification (X-Busy-Reason)', () => {
  const filter = new ProblemDetailsFilter();

  it.each([
    ['bulkhead', new TemporarilyBusyError('Too many transfers on this account')],
    [
      'lock_timeout',
      Object.assign(new Error('lock'), { driverError: { code: PgErrorCode.LOCK_NOT_AVAILABLE } }),
    ],
    ['lock_timeout', Object.assign(new Error('deadlock'), { code: PgErrorCode.DEADLOCK_DETECTED })],
    ['pool_exhausted', new Error('timeout exceeded when trying to connect')],
    [
      'pool_exhausted',
      Object.assign(new Error('too many'), { code: PgErrorCode.TOO_MANY_CONNECTIONS }),
    ],
    ['query_timeout', Object.assign(new Error('stmt'), { code: PgErrorCode.QUERY_CANCELED })],
    ['db_unavailable', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    ['db_unavailable', new Error('Connection terminated unexpectedly')],
  ])(
    'classifies %s via X-Busy-Reason while keeping RFC 7807 body unchanged',
    (expectedReason, err) => {
      const { host, headers, getStatus, getBody } = mockHost();
      filter.catch(err, host);
      expect(getStatus()).toBe(503);
      expect(headers['Retry-After']).toBe(String(RETRY_AFTER_SECONDS));
      expect(headers[BUSY_REASON_HEADER]).toBe(expectedReason);
      expect(getBody()).toEqual({
        type: 'about:blank',
        title: 'Service Unavailable',
        status: 503,
        detail: 'Service temporarily unavailable — please retry.',
        errorCode: ErrorCode.SERVICE_TEMPORARILY_UNAVAILABLE,
        correlationId: 'corr-503',
      });
    },
  );

  it('does not attach X-Busy-Reason on 500 unhandled errors', () => {
    const { host, headers, getStatus } = mockHost();
    filter.catch(new Error('unexpected failure'), host);
    expect(getStatus()).toBe(500);
    expect(headers[BUSY_REASON_HEADER]).toBeUndefined();
  });
});
