import { describe, expect, it } from 'vitest';
import { isSuspension } from './client';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('isSuspension (ML M10)', () => {
  it('is true only for a 403 whose errorCode is ACCOUNT_SUSPENDED', async () => {
    expect(await isSuspension(json(403, { errorCode: 'ACCOUNT_SUSPENDED' }))).toBe(true);
    expect(await isSuspension(json(403, { errorCode: 'FORBIDDEN' }))).toBe(false);
    expect(await isSuspension(json(422, { errorCode: 'ACCOUNT_SUSPENDED' }))).toBe(false);
    expect(await isSuspension(new Response('not json', { status: 403 }))).toBe(false);
  });

  it('leaves the body readable for the caller', async () => {
    const response = json(403, { errorCode: 'ACCOUNT_SUSPENDED' });
    await isSuspension(response);
    expect(await response.json()).toEqual({ errorCode: 'ACCOUNT_SUSPENDED' });
  });
});
