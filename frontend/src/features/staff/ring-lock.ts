import type { Schemas } from '../../api/client';

type GraphNode = Schemas['GraphNodeDto'];

/** One account of the ring the staff can lock from the graph screen. */
export interface RingLockTarget {
  accountId: string;
  ownerName: string | null;
  accountNumber: string | null;
}

/** What locking the ring did: the accounts now locked, and the ones that failed, in the order tried. */
export interface RingLockResult {
  locked: RingLockTarget[];
  failed: { target: RingLockTarget; error: unknown }[];
}

/**
 * The accounts of a graph alert that a ring lock would lock: every node that is ACTIVE, once each.
 * A LOCKED account is already done, and a status of `null` is an account the lock endpoint refuses
 * (the SYSTEM account): neither is sent.
 */
export function ringLockTargets(nodes: readonly GraphNode[]): RingLockTarget[] {
  const seen = new Set<string>();
  const targets: RingLockTarget[] = [];
  for (const node of nodes) {
    if (node.status !== 'ACTIVE' || seen.has(node.accountId)) continue;
    seen.add(node.accountId);
    targets.push({
      accountId: node.accountId,
      ownerName: node.ownerName,
      accountNumber: node.accountNumber,
    });
  }
  return targets;
}

/**
 * Locks the accounts one after the other with the existing one-account endpoint (`lockOne`). A failure
 * does not stop the others: it is kept with its error, so the staff see which accounts are still open
 * and can run the lock again (the screen then offers only those).
 */
export async function lockRing(
  targets: readonly RingLockTarget[],
  lockOne: (accountId: string) => Promise<unknown>,
): Promise<RingLockResult> {
  const result: RingLockResult = { locked: [], failed: [] };
  for (const target of targets) {
    try {
      await lockOne(target.accountId);
      result.locked.push(target);
    } catch (error) {
      result.failed.push({ target, error });
    }
  }
  return result;
}
