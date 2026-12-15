import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { AuditReason } from '@modules/audit';

/** An operator lock of a customer account, as the lock transaction sees it. */
export interface AccountLockedEvent {
  accountId: string;
  operatorId: string;
  /** The audit reason the lock resolved to (`CONFIRMED_FRAUD`, `OPERATOR_LOCK`, ...). */
  reason: AuditReason;
  /** The code of the lock request. */
  correlationId: string;
}

/** Runs inside the lock transaction: a throw rolls the lock back. */
export type AccountLockListener = (
  manager: EntityManager,
  event: AccountLockedEvent,
) => Promise<void>;

/**
 * What other modules do when an operator locks an account, in the same transaction as the lock.
 * The risk module imports this one, so it cannot be called from here directly: it registers a
 * listener instead (ML M10: a lock for a confirmed fraud closes the open flags of the account).
 * Runs also when the account was already locked, so locking again for fraud closes what is left.
 */
@Injectable()
export class AccountLockHooks {
  private readonly listeners: AccountLockListener[] = [];

  register(listener: AccountLockListener): void {
    this.listeners.push(listener);
  }

  async run(manager: EntityManager, event: AccountLockedEvent): Promise<void> {
    for (const listener of this.listeners) await listener(manager, event);
  }
}
