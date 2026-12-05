import { describe, expect, it } from 'vitest';
import type { Schemas } from '../../api/client';
import { lockRing, ringLockTargets } from './ring-lock';

type GraphNode = Schemas['GraphNodeDto'];

const node = (accountId: string, status: GraphNode['status']): GraphNode => ({
  accountId,
  accountNumber: `1000${accountId}`,
  ownerName: `Chủ ${accountId}`,
  role: 'INTERMEDIARY',
  inDegree: 1,
  outDegree: 1,
  hasOpenFlag: false,
  status,
});

describe('ringLockTargets', () => {
  it('keeps every customer account, ACTIVE or LOCKED, once each, in the order of the graph', () => {
    expect(
      ringLockTargets([
        node('a', 'ACTIVE'),
        node('b', 'LOCKED'),
        node('c', null),
        node('d', 'ACTIVE'),
        node('a', 'ACTIVE'),
      ]).map(target => target.accountId),
    ).toEqual(['a', 'b', 'd']);
  });

  it('never sends an account that cannot be locked (SYSTEM)', () => {
    expect(ringLockTargets([node('c', null)])).toEqual([]);
  });
});

describe('lockRing', () => {
  it('locks one account after the other and keeps going past a failure', async () => {
    const calls: string[] = [];
    let running = 0;
    const result = await lockRing(
      ringLockTargets([node('a', 'ACTIVE'), node('b', 'ACTIVE'), node('c', 'ACTIVE')]),
      async id => {
        running += 1;
        expect(running).toBe(1);
        calls.push(id);
        await Promise.resolve();
        running -= 1;
        if (id === 'b') throw new Error('409');
      },
    );
    expect(calls).toEqual(['a', 'b', 'c']);
    expect(result.locked.map(target => target.accountId)).toEqual(['a', 'c']);
    expect(result.failed.map(failure => failure.target.accountId)).toEqual(['b']);
  });

  it('sends nothing when there is nothing to lock', async () => {
    const calls: string[] = [];
    expect(await lockRing([], id => Promise.resolve(calls.push(id)))).toEqual({
      locked: [],
      failed: [],
    });
    expect(calls).toEqual([]);
  });
});
