import { randomUUID } from 'node:crypto';
import { Inject, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { TransactionService } from '@database/transaction.service';
import { AccountsService, ApprovalRequestStore, type PendingApprovalDto } from '@modules/accounts';
import { AuditService } from '@modules/audit';
import { OutboxWriter } from '@modules/outbox';
import { ErrorCode } from '@common/errors/error-code.enum';
import {
  creditBalance,
  debitBalance,
  formatBalance,
  formatMoney,
  parseBalance,
  parsePositiveMoney,
} from '@common/money';
import type { TransferCompleted } from '@common/events';
import { DepositDto, DepositResultDto } from './deposit.dto';
import {
  FUNDING_ACCOUNT_ID,
  LedgerPostingService,
  type StoredResponse,
} from './ledger-posting.service';
import type { Money } from '@common/money';

type Outcome =
  | { kind: 'replay'; stored: StoredResponse }
  | { kind: 'done'; rejected: boolean; result: Record<string, unknown> };

/** The stored answer of a deposit that waits for a second operator (replayed as 202). */
const PENDING_CODE = 202;

@Injectable()
export class DepositService {
  constructor(
    private readonly tx: TransactionService,
    private readonly accounts: AccountsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxWriter,
    private readonly posting: LedgerPostingService,
    private readonly approvals: ApprovalRequestStore,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
  ) {}

  /**
   * UC-3 with the counter controls: above `DEPOSIT_LIMIT_PER_TX` the deposit is refused (422
   * DEPOSIT_LIMIT_EXCEEDED, audited, no transfer row); above `DEPOSIT_APPROVAL_THRESHOLD` it is filed
   * for a second operator (202 PENDING_APPROVAL) and posts only when approved. Both answers are stored
   * under the Idempotency-Key, so a retry never files twice.
   */
  async deposit(
    actor: string,
    key: string,
    body: DepositDto,
    correlationId: string,
  ): Promise<DepositResultDto | PendingApprovalDto> {
    const amount = parsePositiveMoney(body.amount),
      toId = body.toAccountId.toLowerCase();
    const hash = this.posting.hashRequest('/v1/operator/deposits', {
      amount: formatMoney(amount),
      toAccountId: toId,
    });
    const { approvalThreshold } = this.limits.deposit;
    await this.assertWithinCounterLimit(actor, toId, amount, correlationId);
    if ((amount as bigint) > (approvalThreshold as bigint)) {
      const filed = await this.tx.run(async manager => {
        const stored = await this.posting.claimKey(manager, actor, key, hash);
        if (stored) return stored;
        const request = await this.approvals.insert(manager, {
          kind: 'DEPOSIT',
          accountId: toId,
          amount: formatMoney(amount),
          reason: null,
          makerUserId: actor,
        });
        await this.audit.record(manager, {
          actor,
          role: 'operator',
          action: 'approval.request',
          outcome: 'SUCCESS',
          target: { type: 'approval_request', id: request.id },
          correlationId,
          metadata: { id: toId },
        });
        const answer: StoredResponse = {
          code: PENDING_CODE,
          body: { status: 'PENDING_APPROVAL', approvalId: request.id },
        };
        await manager.query(
          'UPDATE idempotency_keys SET response_code=$3,response_body=$4::jsonb WHERE user_id=$1 AND idem_key=$2',
          [actor, key, answer.code, JSON.stringify(answer.body)],
        );
        return answer;
      });
      if (filed.code === PENDING_CODE) return filed.body as unknown as PendingApprovalDto;
      return this.posting.replay<DepositResultDto>(filed);
    }
    const outcome = await this.tx.run<Outcome>(async manager => {
      const stored = await this.posting.claimKey(manager, actor, key, hash);
      if (stored) {
        if (stored.code === PENDING_CODE)
          return { kind: 'done', rejected: false, result: stored.body };
        return { kind: 'replay', stored };
      }
      return this.post(manager, { actor, key, toId, amount, correlationId });
    });
    // The rejection, its audit and the key are committed before the 422 leaves.
    if (outcome.kind === 'replay') return this.posting.replay<DepositResultDto>(outcome.stored);
    if (outcome.rejected) throw new UnprocessableEntityException(outcome.result);
    return outcome.result as unknown as DepositResultDto;
  }

  /**
   * The checker approves a filed deposit: the posting runs in the caller's transaction, under the
   * approval row lock, with the checker as the actor and the approval id as the idempotency key.
   * Returns the transfer id, or the reject reason when the destination is no longer ACTIVE (the
   * REJECTED transfer is stored like any deposit and the request is still APPROVED).
   */
  async postApproved(
    manager: EntityManager,
    input: {
      checker: string;
      approvalId: string;
      toId: string;
      amount: Money;
      correlationId: string;
    },
  ): Promise<{ transferId: string; rejected: boolean }> {
    const key = `approval:${input.approvalId}`;
    const hash = this.posting.hashRequest('/v1/operator/deposits', {
      amount: formatMoney(input.amount),
      toAccountId: input.toId,
    });
    const stored = await this.posting.claimKey(manager, input.checker, key, hash);
    if (stored) throw new Error('Approval was already posted');
    const done = await this.post(manager, {
      actor: input.checker,
      key,
      toId: input.toId,
      amount: input.amount,
      correlationId: input.correlationId,
    });
    return { transferId: String(done.result.transferId), rejected: done.rejected };
  }

  /** The hard cap of a counter deposit: refused (422, audited, no transfer row) above `DEPOSIT_LIMIT_PER_TX`. */
  private async assertWithinCounterLimit(
    actor: string,
    toId: string,
    amount: Money,
    correlationId: string,
  ): Promise<void> {
    if (!this.exceedsCounterLimit(amount)) return;
    await this.auditCounterLimit(actor, toId, correlationId);
    throw new UnprocessableEntityException({
      errorCode: ErrorCode.DEPOSIT_LIMIT_EXCEEDED,
      message: 'Deposit amount is above the counter limit',
    });
  }

  private exceedsCounterLimit(amount: Money): boolean {
    return (amount as bigint) > (this.limits.deposit.perTx as bigint);
  }

  /** Outside a transaction (the old route) through `recordDenied`; inside the engine's, with its manager. */
  private auditCounterLimit(
    actor: string,
    toId: string,
    correlationId: string,
    manager?: EntityManager,
  ): Promise<void> {
    const entry = {
      actor,
      role: 'operator' as const,
      action: 'deposit' as const,
      target: { type: 'account' as const, id: toId },
      correlationId,
      metadata: { id: toId, reason: ErrorCode.DEPOSIT_LIMIT_EXCEEDED },
    };
    return manager
      ? this.audit.record(manager, { ...entry, outcome: 'DENIED' })
      : this.audit.recordDenied(entry);
  }

  /**
   * A deposit the workflow engine posts (ADR-25), in the engine's transaction. The approval threshold is
   * not checked here: the workflow's Guard node decides whether a checker must approve first. The hard
   * cap still applies, and the step posts once: its key is `wf:<instance>:<node>`.
   */
  async postForWorkflow(
    manager: EntityManager,
    input: {
      actor: string;
      instanceId: string;
      nodeId: string;
      toId: string;
      amount: Money;
      correlationId: string;
    },
  ): Promise<{ transferId: string | null; errorCode: string | null }> {
    const { actor, instanceId, nodeId, toId, amount, correlationId } = input;
    if (this.exceedsCounterLimit(amount)) {
      await this.auditCounterLimit(actor, toId, correlationId, manager);
      return { transferId: null, errorCode: ErrorCode.DEPOSIT_LIMIT_EXCEEDED };
    }
    const key = `wf:${instanceId}:${nodeId}`;
    const hash = this.posting.hashRequest('/v1/workflow/deposit', {
      amount: formatMoney(amount),
      toAccountId: toId,
    });
    const stored = await this.posting.claimKey(manager, actor, key, hash);
    if (stored) throw new Error('Workflow step was already posted');
    const done = await this.post(manager, { actor, key, toId, amount, correlationId });
    return {
      transferId: String(done.result.transferId),
      errorCode: done.rejected ? ErrorCode.ACCOUNT_NOT_ACTIVE : null,
    };
  }

  private async post(
    manager: EntityManager,
    input: { actor: string; key: string; toId: string; amount: Money; correlationId: string },
  ): Promise<{ kind: 'done'; rejected: boolean; result: Record<string, unknown> }> {
    const { actor, key, toId, amount, correlationId } = input;
    {
      const locked = await this.accounts.lockForUpdate([FUNDING_ACCOUNT_ID, toId], manager);
      const funding = locked.find(a => a.id === FUNDING_ACCOUNT_ID),
        target = locked.find(a => a.id === toId);
      if (
        !funding ||
        funding.type !== 'SYSTEM' ||
        funding.customerId !== null ||
        funding.status !== 'ACTIVE'
      )
        throw new Error('Funding account unavailable');
      const customerTarget =
        target && target.type !== 'SYSTEM' && target.customerId !== null && target.userId !== null
          ? target
          : undefined;
      const rejected = !customerTarget || customerTarget.status !== 'ACTIVE';
      // Compute before updates. Overflow is an internal capacity failure and rolls back the key.
      const fromBefore = parseBalance(funding.balance);
      const fromAfter = rejected ? undefined : debitBalance(fromBefore, amount);
      const toAfter = rejected
        ? undefined
        : creditBalance(parseBalance(customerTarget.balance), amount);
      const transfer = await this.posting.insertTransfer(manager, {
        type: 'DEPOSIT',
        fromAccountId: FUNDING_ACCOUNT_ID,
        toAccountId: customerTarget?.id ?? null,
        amount,
        rejectReason: rejected ? ErrorCode.ACCOUNT_NOT_ACTIVE : null,
        actor,
        correlationId,
      });
      if (!rejected && customerTarget && fromAfter !== undefined && toAfter !== undefined) {
        await this.posting.postDoubleEntry(manager, {
          transferId: transfer.id,
          debitAccountId: FUNDING_ACCOUNT_ID,
          creditAccountId: customerTarget.id,
          amount,
          debitBalanceAfter: fromAfter,
          creditBalanceAfter: toAfter,
        });
      }
      await this.audit.record(manager, {
        actor,
        role: 'operator',
        action: 'deposit',
        outcome: rejected ? 'REJECTED' : 'SUCCESS',
        target: { type: 'transfer', id: transfer.id },
        correlationId,
        metadata: rejected ? { id: toId, reason: ErrorCode.ACCOUNT_NOT_ACTIVE } : { id: toId },
      });
      if (!rejected && customerTarget) {
        const event: TransferCompleted = {
          eventId: randomUUID(),
          eventType: 'TransferCompleted',
          occurredAt: transfer.created_at.toISOString(),
          correlationId,
          transferId: transfer.id,
          type: 'DEPOSIT',
          fromAccountId: FUNDING_ACCOUNT_ID,
          toAccountId: customerTarget.id,
          amount: formatMoney(amount),
          fromBalanceBefore: formatBalance(fromBefore),
          fromAccountCreatedAt: funding.createdAt.toISOString(),
          toAccountCreatedAt: customerTarget.createdAt.toISOString(),
          fromUserId: null,
          toUserId: customerTarget.userId!,
          sameOwner: false,
        };
        await this.outbox.add(manager, event);
      }
      const result: Record<string, unknown> = rejected
        ? {
            errorCode: ErrorCode.ACCOUNT_NOT_ACTIVE,
            transferId: transfer.id,
            message: 'Destination account is not active',
          }
        : { transferId: transfer.id, status: 'COMPLETED' as const };
      await this.posting.storeResult(manager, actor, key, transfer.id, {
        code: rejected ? 422 : 201,
        body: result,
      });
      return { kind: 'done', rejected, result };
    }
  }
}
