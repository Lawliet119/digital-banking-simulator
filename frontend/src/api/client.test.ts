import { describe, expect, it } from 'vitest';
import { suspensionOf } from './client';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('suspensionOf (ML M10, ADR-26)', () => {
  it('reads an account under review', async () => {
    const body = { errorCode: 'ACCOUNT_SUSPENDED', suspension: 'UNDER_REVIEW' };
    expect(await suspensionOf(json(403, body))).toBe('UNDER_REVIEW');
  });

  it('reads a locked account, also when the answer does not say which', async () => {
    const body = { errorCode: 'ACCOUNT_SUSPENDED', suspension: 'LOCKED' };
    expect(await suspensionOf(json(403, body))).toBe('LOCKED');
    expect(await suspensionOf(json(403, { errorCode: 'ACCOUNT_SUSPENDED' }))).toBe('LOCKED');
  });

  it('is null for anything that is not a 403 ACCOUNT_SUSPENDED', async () => {
    expect(await suspensionOf(json(403, { errorCode: 'FORBIDDEN' }))).toBeNull();
    expect(await suspensionOf(json(422, { errorCode: 'ACCOUNT_SUSPENDED' }))).toBeNull();
    expect(await suspensionOf(new Response('not json', { status: 403 }))).toBeNull();
  });

  it('leaves the body readable for the caller', async () => {
    const response = json(403, { errorCode: 'ACCOUNT_SUSPENDED' });
    await suspensionOf(response);
    expect(await response.json()).toEqual({ errorCode: 'ACCOUNT_SUSPENDED' });
  });
});
