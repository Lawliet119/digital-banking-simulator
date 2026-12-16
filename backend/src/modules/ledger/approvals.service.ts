import { Injectable, NotFoundException } from '@nestjs/common';
import { TransactionService } from '@database/transaction.service';
import {
  ApprovalRequestStore,
  OperatorAccountStatusService,
  type ApprovalListDto,
} from '@modules/accounts';
import { AuditService } from '@modules/audit';
import type { ApprovalDecisionDto } from './approval-decision.dto';

/**
 * The checker's side of maker-checker on the operator queue. Only an unlock is decided here, and it is
 * handed to the accounts module, which owns the account status. A counter deposit has its own four eyes
 * in the `counter-deposit` workflow (ADR-25); DEPOSIT rows from before that stay as history.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    private readonly tx: TransactionService,
    private readonly store: ApprovalRequestStore,
    private readonly audit: AuditService,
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
    const kind = await this.tx.run(manager => this.store.kindOf(manager, approvalId));
    // A risk configuration is decided by an admin, and an old DEPOSIT request by nobody.
    if (kind !== 'UNLOCK') throw new NotFoundException('Approval request not found');
    await this.status.decideUnlock(checkerId.toLowerCase(), approvalId, approve, correlationId);
    return {
      approvalId,
      status: approve ? 'APPROVED' : 'REJECTED',
      transferId: null,
      rejectReason: null,
    };
  }
}
