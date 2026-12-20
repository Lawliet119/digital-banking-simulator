import type { EventType } from '@common/events';

/** One queue per consumer (docs/03 §10): a message in a shared queue reaches only one of them. */
export type OutboxQueue = 'risk' | 'notification';

/**
 * Routing table of the relay: every queue that cares about an event gets its own copy. v1 does not
 * publish `TransferRejected` (nobody consumes it), see docs/03 §10.
 */
export const OUTBOX_ROUTES: Readonly<Record<EventType, readonly OutboxQueue[]>> = {
  TransferCompleted: ['risk', 'notification'],
  AccountStatusChanged: ['notification'],
};

/** ADR-17: the relay reads this from the payload; the consumers of the other queues would skip it. */
export const isDonation = (payload: { deferredCredit?: unknown }): boolean =>
  payload.deferredCredit === true;

/** The queues that have work to do for this event. */
export function routesOf(
  eventType: EventType,
  payload: { deferredCredit?: unknown },
): readonly OutboxQueue[] {
  return isDonation(payload) ? ['notification'] : OUTBOX_ROUTES[eventType];
}

export const ROUTED_EVENT_TYPES: readonly string[] = Object.keys(OUTBOX_ROUTES);
