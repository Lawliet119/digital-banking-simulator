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

type PreviewAccount = Schemas['LockPreviewAccountDto'];

/** BL-469: the accounts ticked when the lock form opens: every account of the ring but a donation fund. */
export function defaultLockSelection(accounts: readonly PreviewAccount[]): Set<string> {
  return new Set(accounts.filter(account => !account.fund).map(account => account.accountId));
}

/**
 * How many OPEN flags locking the selected accounts closes: the union of their flags, so a flag between two
 * selected accounts counts once.
 */
export function flagsClosedBy(
  accounts: readonly PreviewAccount[],
  selected: ReadonlySet<string>,
): number {
  const ids = new Set<string>();
  for (const account of accounts) {
    if (selected.has(account.accountId)) for (const id of account.openFlagTransferIds) ids.add(id);
  }
  return ids.size;
}

/** The lock targets of the selected preview accounts, in the order of the preview. */
export function selectedTargets(
  accounts: readonly PreviewAccount[],
  selected: ReadonlySet<string>,
): RingLockTarget[] {
  return accounts
    .filter(account => selected.has(account.accountId))
    .map(({ accountId, ownerName, accountNumber, status }) => ({
      accountId,
      ownerName,
      accountNumber,
      status,
    }));
}
