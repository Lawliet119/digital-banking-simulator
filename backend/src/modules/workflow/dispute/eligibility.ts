/** Which transfer a customer may still ask to have looked into (ADR-28). */
import type { TransferFacts } from '@modules/ledger';

export const DISPUTE_WINDOW_DAYS = Symbol('DISPUTE_WINDOW_DAYS');

/** Circular 15/2024/TT-NHNN art. 6: the customer has at least this long to ask. */
export const MIN_DISPUTE_WINDOW_DAYS = 60;

/** The configured window; anything missing or below the minimum of the law is the minimum. */
export function disputeWindowDays(env: NodeJS.ProcessEnv): number {
  const days = Number(env.DISPUTE_WINDOW_DAYS);
  return Number.isInteger(days) && days > MIN_DISPUTE_WINDOW_DAYS ? days : MIN_DISPUTE_WINDOW_DAYS;
}

/** A completed transfer between customers that the caller sent, not older than the window. */
export function mayBeDisputed(
  transfer: TransferFacts,
  userId: string,
  windowDays: number,
  now: Date,
): boolean {
  return (
    transfer.senderUserId === userId &&
    transfer.type === 'TRANSFER' &&
    transfer.status === 'COMPLETED' &&
    now.getTime() - transfer.createdAt.getTime() <= windowDays * 24 * 60 * 60 * 1000
  );
}
