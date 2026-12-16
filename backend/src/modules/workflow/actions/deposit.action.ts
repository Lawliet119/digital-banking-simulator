import { Injectable } from '@nestjs/common';
import { accountIdByNumber } from '@modules/accounts';
import { DepositService } from '@modules/ledger';
import { parsePositiveMoney } from '@common/money';
import { ErrorCode } from '@common/errors/error-code.enum';
import { DepositAllowance } from '../deposit-allowance';
import { transferNote } from './transfer-note';
import type { ActionContext, ActionResult, WorkflowAction } from './action';

/**
 * `deposit`: credits a customer account from the funding account, as the approver when there was one.
 * Without an approval it only credits what the account's day still allows: a graph is data an admin
 * publishes, so the four-eyes rule is held here and not by the graph's Guard.
 */
@Injectable()
export class DepositAction implements WorkflowAction {
  readonly name = 'deposit';
  readonly requiredParams = ['accountNumber', 'amount'];
  readonly allowedStart = { roles: ['operator'], kind: 'maker' } as const;

  constructor(
    private readonly deposits: DepositService,
    private readonly allowance: DepositAllowance,
  ) {}

  async run(ctx: ActionContext, params: Record<string, string>): Promise<ActionResult> {
    let amount;
    try {
      amount = parsePositiveMoney(params.amount);
    } catch {
      return { ok: false, errorCode: 'INVALID_PARAMS' };
    }
    const toId = await accountIdByNumber(ctx.manager, params.accountNumber);
    if (!toId) return { ok: false, errorCode: 'ACCOUNT_NOT_FOUND' };
    await this.allowance.lock(ctx.manager, [params.accountNumber]);
    if (!ctx.approverId) {
      const left = await this.allowance.remaining(
        ctx.manager,
        params.accountNumber,
        ctx.instanceId,
      );
      if ((amount as bigint) > left) {
        const reason = ErrorCode.DEPOSIT_APPROVAL_REQUIRED;
        await this.deposits.auditDenied(
          ctx.manager,
          ctx.starterId,
          toId.toLowerCase(),
          ctx.correlationId,
          reason,
        );
        return { ok: false, errorCode: reason };
      }
    }
    const done = await this.deposits.postForWorkflow(ctx.manager, {
      note: transferNote(params.note),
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
