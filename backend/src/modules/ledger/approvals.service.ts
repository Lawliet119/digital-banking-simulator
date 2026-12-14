import { Injectable, NotFoundException } from '@nestjs/common';
import { TransactionService } from '@database/transaction.service';
import { ErrorCode } from '@common/errors/error-code.enum';
import { parsePositiveMoney } from '@common/money';
import {
  ApprovalRequestStore,
  OperatorAccountStatusService,
  type ApprovalListDto,
} from '@modules/accounts';
import { AuditService } from '@modules/audit';
import type { ApprovalDecisionDto } from './approval-decision.dto';
import { DepositService } from './deposit.service';

/**
 * The checker's side of maker-checker. A deposit is decided here (it posts to the ledger); an unlock is
 * handed to the accounts module, which owns the account status. Either way the decision row, its audit
 * and the action itself commit together.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly tx: TransactionService,
    private readonly store: ApprovalRequestStore,
    private readonly audit: AuditService,
    private readonly deposits: DepositService,
    private readonly status: OperatorAccountStatusService,
  ) {}

  list(operatorId: string, correlationId: string): Promise<ApprovalListDto> {
    return this.tx.run(async manager => {
      const items = await this.store.list(manager, operatorId);
      await this.audit.record(manager, {
        actor: operatorId,
        role: 'operator',
        action: 'approval.list',
        outcome: 'SUCCESS',
        target: { type: 'user', id: operatorId },
        correlationId,
        metadata: { count: items.length },
      });
      return { items };
    });
  }

  async decide(
    checkerId: string,
    approvalId: string,
    approve: boolean,
    correlationId: string,
  ): Promise<ApprovalDecisionDto> {
    const checker = checkerId.toLowerCase();
    const kind = await this.tx.run(manager => this.store.kindOf(manager, approvalId));
    // A risk configuration is decided by an admin, on the admin route: never through the operator queue.
    if (!kind || kind === 'RISK_CONFIG') throw new NotFoundException('Approval request not found');
    if (kind === 'UNLOCK') {
      await this.status.decideUnlock(checker, approvalId, approve, correlationId);
      return {
        approvalId,
        status: approve ? 'APPROVED' : 'REJECTED',
        transferId: null,
        rejectReason: null,
      };
    }
    return this.tx.run(async manager => {
      const request = await this.store.lockForDecision(manager, approvalId, checker);
      let transferId: string | null = null;
      let rejected = false;
      if (approve) {
        const posted = await this.deposits.postApproved(manager, {
          checker,
          approvalId: request.id,
          toId: request.accountId,
          amount: parsePositiveMoney(request.amount ?? ''),
          correlationId,
        });
        transferId = posted.transferId;
        rejected = posted.rejected;
      }
      await this.store.decide(manager, request.id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        checkerUserId: checker,
        ...(transferId ? { transferId } : {}),
      });
      await this.audit.record(manager, {
        actor: checker,
        role: 'operator',
        action: approve ? 'approval.approve' : 'approval.reject',
        outcome: 'SUCCESS',
        target: { type: 'approval_request', id: request.id },
        correlationId,
        metadata: { id: request.accountId },
      });
      return {
        approvalId: request.id,
        status: approve ? ('APPROVED' as const) : ('REJECTED' as const),
        transferId,
        rejectReason: rejected ? ErrorCode.ACCOUNT_NOT_ACTIVE : null,
      };
    });
  }
}
