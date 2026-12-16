import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { AccountsService } from '@modules/accounts';
import { AuditService } from '@modules/audit';
import { OutboxWriter } from '@modules/outbox';
import { ErrorCode } from '@common/errors/error-code.enum';
import {
  creditBalance,
  debitBalance,
  formatBalance,
  formatMoney,
  parseBalance,
} from '@common/money';
import type { TransferCompleted } from '@common/events';
import { FUNDING_ACCOUNT_ID, LedgerPostingService } from './ledger-posting.service';
import type { Money } from '@common/money';

@Injectable()
export class DepositService {
  constructor(
    private readonly accounts: AccountsService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxWriter,
    private readonly posting: LedgerPostingService,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
  ) {}

  private exceedsCounterLimit(amount: Money): boolean {
    return (amount as bigint) > (this.limits.deposit.perTx as bigint);
  }

  /** Counter deposits credited to this account since 00:00 in Vietnam, in dong. */
  async postedToday(manager: EntityManager, accountNumber: string): Promise<bigint> {
    const [{ total }] = await manager.query<{ total: string }[]>(
      `SELECT coalesce(sum(e.amount), 0)::text AS total
         FROM ledger_entries e JOIN transfers t ON t.id = e.transfer_id
        WHERE e.account_id = (SELECT id FROM accounts WHERE account_number = $1)
          AND e.direction = 'CREDIT' AND t.type = 'DEPOSIT'
          AND e.created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh')
                              AT TIME ZONE 'Asia/Ho_Chi_Minh'`,
      [accountNumber],
    );
    return BigInt(total);
  }

  /** A counter deposit that was not posted, with the rule that stopped it. */
  auditDenied(
    manager: EntityManager,
    actor: string,
    toId: string,
    correlationId: string,
    reason: ErrorCode,
  ): Promise<void> {
    return this.audit.record(manager, {
      actor,
      role: 'operator',
      action: 'deposit',
      outcome: 'DENIED',
      target: { type: 'account', id: toId },
      correlationId,
      metadata: { id: toId, reason },
    });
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
      /** The description of the transfer, as the customer will read it; `null` for none. */
      note?: string | null;
    },
  ): Promise<{ transferId: string | null; errorCode: string | null }> {
    const { actor, instanceId, nodeId, toId, amount, correlationId, note = null } = input;
    if (this.exceedsCounterLimit(amount)) {
      await this.auditDenied(manager, actor, toId, correlationId, ErrorCode.DEPOSIT_LIMIT_EXCEEDED);
      return { transferId: null, errorCode: ErrorCode.DEPOSIT_LIMIT_EXCEEDED };
    }
    const key = `wf:${instanceId}:${nodeId}`;
    const hash = this.posting.hashRequest('/v1/workflow/deposit', {
      amount: formatMoney(amount),
      toAccountId: toId,
    });
    const stored = await this.posting.claimKey(manager, actor, key, hash);
    if (stored) throw new Error('Workflow step was already posted');
    const done = await this.post(manager, { actor, key, toId, amount, correlationId, note });
    return {
      transferId: String(done.result.transferId),
      errorCode: done.rejected ? ErrorCode.ACCOUNT_NOT_ACTIVE : null,
    };
  }

  private async post(
    manager: EntityManager,
    input: {
      actor: string;
      key: string;
      toId: string;
      amount: Money;
      correlationId: string;
      note?: string | null;
    },
  ): Promise<{ kind: 'done'; rejected: boolean; result: Record<string, unknown> }> {
    const { actor, key, toId, amount, correlationId, note = null } = input;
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
          ...(note !== null && { note: { message: note } }),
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
