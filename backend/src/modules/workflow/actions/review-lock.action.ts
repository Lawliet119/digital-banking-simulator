import { Injectable } from '@nestjs/common';
import { AccountReviewLockService } from '@modules/accounts';
import type { ActionContext, ActionResult, WorkflowAction } from './action';

/** `review_lock`: locks a customer account until the decision of a checker (ADR-26), as the maker who started the run. */
@Injectable()
export class ReviewLockAction implements WorkflowAction {
  readonly name = 'review_lock';
  readonly requiredParams = ['accountNumber'];
  readonly allowedStart = { roles: ['operator'], kind: 'maker' } as const;

  constructor(private readonly locks: AccountReviewLockService) {}

  run(ctx: ActionContext, params: Record<string, string>): Promise<ActionResult> {
    // A lock taken after the checker decided would be one they never looked at.
    if (ctx.decision) return Promise.resolve({ ok: false, errorCode: 'HUMAN_DECISION_REQUIRED' });
    return this.locks.review(ctx.manager, {
      accountNumber: params.accountNumber,
      instanceId: ctx.instanceId,
      actor: ctx.starterId,
      correlationId: ctx.correlationId,
      afterCommit: ctx.afterCommit,
    });
  }
}
