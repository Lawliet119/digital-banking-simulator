import { Injectable } from '@nestjs/common';
import { AccountReviewLockService } from '@modules/accounts';
import type { ActionContext, ActionResult, WorkflowAction } from './action';

/** `release_lock`: lifts the review lock of this run (ADR-26), as the person who decided. */
@Injectable()
export class ReleaseLockAction implements WorkflowAction {
  readonly name = 'release_lock';
  readonly requiredParams = ['accountNumber'];
  readonly allowedStart = { roles: ['operator'], kind: 'maker' } as const;

  constructor(private readonly locks: AccountReviewLockService) {}

  run(ctx: ActionContext, params: Record<string, string>): Promise<ActionResult> {
    if (!ctx.deciderId || ctx.decision !== 'rejected')
      return Promise.resolve({ ok: false, errorCode: 'HUMAN_DECISION_REQUIRED' });
    return this.locks.release(ctx.manager, {
      accountNumber: params.accountNumber,
      instanceId: ctx.instanceId,
      actor: ctx.deciderId,
      correlationId: ctx.correlationId,
    });
  }
}
