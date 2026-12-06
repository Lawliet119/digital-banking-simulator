import { Injectable, type OnModuleInit } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AccountLockHooks, type AccountLockedEvent } from '@modules/accounts';
import { AuditReason, AuditService } from '@modules/audit';
import { closeOpenFlags } from './flag-closing';

/**
 * ML M10: locking an account for a confirmed fraud is the conclusion of its flags. Every OPEN flag on a
 * transfer the account sent or received becomes CONFIRMED_FRAUD, by the operator who locked, in the lock
 * transaction. A lock for any other reason (customer request, compliance hold, a free note) leaves the
 * flags open.
 */
@Injectable()
export class FraudLockListener implements OnModuleInit {
  constructor(
    private readonly hooks: AccountLockHooks,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.hooks.register((manager, event) => this.onLocked(manager, event));
  }

  async onLocked(manager: EntityManager, event: AccountLockedEvent): Promise<void> {
    if (event.reason !== AuditReason.CONFIRMED_FRAUD) return;
    await closeOpenFlags(
      manager,
      this.audit,
      { accountId: event.accountId },
      {
        decision: 'CONFIRMED_FRAUD',
        closedBy: 'ACCOUNT_LOCK',
        actor: event.operatorId,
        requestCorrelationId: event.correlationId,
        note: null,
      },
    );
  }
}
