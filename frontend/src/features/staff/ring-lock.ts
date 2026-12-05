import type { Schemas } from '../../api/client';

type GraphNode = Schemas['GraphNodeDto'];

/** One account of the ring the staff lock from the graph screen. */
export interface RingLockTarget {
  accountId: string;
  ownerName: string | null;
  accountNumber: string | null;
  status: 'ACTIVE' | 'LOCKED';
}

/** What locking the ring did: the accounts the server accepted, and the ones that failed, in the order tried. */
export interface RingLockResult {
  locked: RingLockTarget[];
  failed: { target: RingLockTarget; error: unknown }[];
}

/**
 * The accounts of a graph alert that a ring lock sends, once each: every customer account, ACTIVE or
 * already LOCKED. Locking again an account that is locked costs nothing and, for `CONFIRMED_FRAUD`, closes
 * the flags it still has open (ML M10). A status of `null` is an account the lock endpoint refuses (the
 * SYSTEM account): never sent.
 */
export function ringLockTargets(nodes: readonly GraphNode[]): RingLockTarget[] {
  const seen = new Set<string>();
  const targets: RingLockTarget[] = [];
  for (const node of nodes) {
    if (node.status === null || seen.has(node.accountId)) continue;
    seen.add(node.accountId);
    targets.push({
      accountId: node.accountId,
      ownerName: node.ownerName,
      accountNumber: node.accountNumber,
      status: node.status,
    });
  }
  return targets;
}

/**
 * Locks the accounts one after the other with the existing one-account endpoint (`lockOne`). A failure
 * does not stop the others: it is kept with its error, so the staff see which accounts failed and can
 * run the lock again.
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
