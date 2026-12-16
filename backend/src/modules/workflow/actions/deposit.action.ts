import { Injectable } from '@nestjs/common';
import { accountIdByNumber } from '@modules/accounts';
import { DepositService } from '@modules/ledger';
import { parsePositiveMoney } from '@common/money';
import type { ActionContext, ActionResult, WorkflowAction } from './action';

/** `deposit`: credits a customer account from the funding account, as the approver when there was one. */
@Injectable()
export class DepositAction implements WorkflowAction {
  readonly name = 'deposit';
  readonly requiredParams = ['accountNumber', 'amount'];
  readonly allowedStart = { roles: ['operator'], kind: 'maker' } as const;

  constructor(private readonly deposits: DepositService) {}

  async run(ctx: ActionContext, params: Record<string, string>): Promise<ActionResult> {
    let amount;
    try {
      amount = parsePositiveMoney(params.amount);
    } catch {
      return { ok: false, errorCode: 'INVALID_PARAMS' };
    }
    const toId = await accountIdByNumber(ctx.manager, params.accountNumber);
    if (!toId) return { ok: false, errorCode: 'ACCOUNT_NOT_FOUND' };
    const done = await this.deposits.postForWorkflow(ctx.manager, {
      actor: ctx.approverId ?? ctx.starterId,
      instanceId: ctx.instanceId,
      nodeId: ctx.nodeId,
      toId: toId.toLowerCase(),
      amount,
      correlationId: ctx.correlationId,
    });
    return done.errorCode ? { ok: false, errorCode: done.errorCode } : { ok: true };
  }
}
