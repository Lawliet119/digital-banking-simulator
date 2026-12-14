import { randomUUID } from 'node:crypto';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { limitsConfig } from '@config/limits.config';
import { TransactionService } from '@database/transaction.service';
import { AuditReason, AuditService } from '@modules/audit';
import { IdentityService } from '@modules/identity';
import { OutboxWriter } from '@modules/outbox';
import { AccountLockHooks } from './account-lock-hooks';
import { ApprovalRequestStore, type PendingApprovalDto } from './approval-requests';
import {
  OperatorAccountStatusResponseDto,
  fingerprintReason,
  parseAccountUuid,
  lockReasonText,
  parseLockBody,
  parseStatusReason,
  resolveLockReason,
  resolveUnlockReason,
} from './operator-account-status.dto';

export const ACCOUNT_LOCK_ACTION = 'account.lock';
export const ACCOUNT_UNLOCK_ACTION = 'account.unlock';

/**
 * The lock codes under which the owner is suspended (`SuspendedCustomerGuard`): lifting one of these is a
 * decision of two operators (maker-checker). A NULL code is a lock from before BL-472, treated the same.
 */
export const INVESTIGATION_LOCK_REASONS: ReadonlySet<string> = new Set([
  'CONFIRMED_FRAUD',
  'SUSPICIOUS_ACTIVITY',
  'COMPLIANCE_HOLD',
]);

interface LockedCustomerAccountRow {
  id: string;
  type: 'CHECKING' | 'SAVINGS';
  status: 'ACTIVE' | 'LOCKED';
  lockReason: string | null;
  updatedAt: Date;
  ownerUserId: string;
}

interface AccountStatusChangeOutcome {
  response: OperatorAccountStatusResponseDto;
  revocation?: { userId: string; revokedAt: Date };
}

const SELECT_CUSTOMER_ACCOUNT_FOR_UPDATE_SQL = `
SELECT
  a.id,
  a.type,
  a.status,
  a.lock_reason AS "lockReason",
  a.updated_at AS "updatedAt",
  c.user_id AS "ownerUserId"
FROM accounts a
JOIN customers c ON c.id = a.customer_id
WHERE a.id = $1::uuid
FOR NO KEY UPDATE OF a
`;

const UPDATE_ACCOUNT_STATUS_SQL = `
UPDATE accounts
SET status = $2, lock_reason = $3, updated_at = clock_timestamp()
WHERE id = $1::uuid
RETURNING updated_at AS "updatedAt"
`;

/** BL-472: locking a LOCKED account again replaces the reason of the lock (and so what the guard does). */
const UPDATE_LOCK_REASON_SQL = 'UPDATE accounts SET lock_reason = $2 WHERE id = $1::uuid';

@Injectable()
export class OperatorAccountStatusService {
  constructor(
    private readonly tx: TransactionService,
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxWriter,
    private readonly lockHooks: AccountLockHooks,
    private readonly approvals: ApprovalRequestStore,
    @Inject(limitsConfig.KEY) private readonly limits: ConfigType<typeof limitsConfig>,
  ) {}

  /**
   * UC-11 / FR-ACC-03 / FR-ID-05 / BR-12 / BR-13.
   * Locks a customer account in one transaction: row lock (`FOR NO KEY UPDATE OF a`), status transition,
   * `users.sessions_revoked_at = clock_timestamp()`, fail-closed audit row, and `AccountStatusChanged`
   * outbox event (which never includes the lock reason).
   */
  async lock(
    operatorId: string,
    accountId: string,
    rawBody: unknown,
    correlationId: string,
  ): Promise<OperatorAccountStatusResponseDto> {
    const normalizedAccountId = parseAccountUuid(accountId);
    const body = parseLockBody(rawBody);
    const result = await this.changeStatus({
      operatorId,
      normalizedAccountId,
      normalizedReason: lockReasonText(body),
      correlationId,
      targetStatus: 'LOCKED',
      action: ACCOUNT_LOCK_ACTION,
      auditReason: resolveLockReason(body.reason),
      revokeOwnerSessions: true,
    });
    // A lock never waits for approval.
    return result as OperatorAccountStatusResponseDto;
  }

  /**
   * UC-11 / FR-ACC-03 / BR-13.
   * Unlocks a customer account in one transaction: row lock (`FOR NO KEY UPDATE OF a`), status transition,
   * fail-closed audit row, and `AccountStatusChanged` outbox event. Does not clear `sessions_revoked_at`.
   * Maker-checker: when the account is locked for an investigation code and `FOUR_EYES_UNLOCK` is on,
   * nothing changes but a request for a second operator (`PENDING_APPROVAL`, answered as 202).
   */
  async unlock(
    operatorId: string,
    accountId: string,
    rawBody: unknown,
    correlationId: string,
  ): Promise<OperatorAccountStatusResponseDto | PendingApprovalDto> {
    const normalizedAccountId = parseAccountUuid(accountId);
    const normalizedReason = parseStatusReason(rawBody);
    return this.changeStatus({
      operatorId,
      normalizedAccountId,
      normalizedReason,
      correlationId,
      targetStatus: 'ACTIVE',
      action: ACCOUNT_UNLOCK_ACTION,
      auditReason: resolveUnlockReason(normalizedReason),
      revokeOwnerSessions: false,
      fourEyes: this.limits.fourEyesUnlock,
    });
  }

  /**
   * The checker's side of an unlock request: approve runs the unlock in the same transaction as the
   * decision (one commit: the account is ACTIVE exactly when the request is APPROVED); reject only
   * records the decision. Refuses a request the caller filed (422) or one already decided (409).
   */
  async decideUnlock(
    checkerId: string,
    approvalId: string,
    approve: boolean,
    correlationId: string,
  ): Promise<OperatorAccountStatusResponseDto | undefined> {
    const checker = checkerId.toLowerCase();
    const correlation = correlationId.toLowerCase();
    const outcome = await this.tx.run(async manager => {
      const request = await this.approvals.lockForDecision(manager, approvalId, checker);
      if (request.kind !== 'UNLOCK') throw new NotFoundException('Approval request not found');
      await this.approvals.decide(manager, request.id, {
        status: approve ? 'APPROVED' : 'REJECTED',
        checkerUserId: checker,
      });
      await this.audit.record(manager, {
        actor: checker,
        role: 'operator',
        action: approve ? 'approval.approve' : 'approval.reject',
        outcome: 'SUCCESS',
        target: { type: 'approval_request', id: request.id },
        correlationId: correlation,
        metadata: { id: request.accountId },
      });
      if (!approve) return undefined;
      const applied = await this.applyStatusChange(manager, {
        operatorId: checker,
        normalizedAccountId: request.accountId,
        normalizedReason: request.reason ?? 'OPERATOR_UNLOCK',
        correlationId: correlation,
        targetStatus: 'ACTIVE',
        action: ACCOUNT_UNLOCK_ACTION,
        auditReason: resolveUnlockReason(request.reason ?? 'OPERATOR_UNLOCK'),
        revokeOwnerSessions: false,
      });
      return 'pending' in applied ? undefined : applied.response;
    });
    return outcome;
  }

  private async changeStatus(params: {
    operatorId: string;
    normalizedAccountId: string;
    normalizedReason: string;
    correlationId: string;
    targetStatus: 'ACTIVE' | 'LOCKED';
    action: typeof ACCOUNT_LOCK_ACTION | typeof ACCOUNT_UNLOCK_ACTION;
    auditReason: AuditReason;
    revokeOwnerSessions: boolean;
    /** Unlock only: an investigation lock is not lifted here but filed for a second operator. */
    fourEyes?: boolean;
  }): Promise<OperatorAccountStatusResponseDto | PendingApprovalDto> {
    const outcome = await this.tx.run(manager => this.applyStatusChange(manager, params));
    if ('pending' in outcome) return outcome.pending;
    // Publish only the outcome of the attempt that committed. No Redis I/O survives a retry.
    if (outcome.revocation) {
      await this.identity.publishRevocation(
        outcome.revocation.userId,
        outcome.revocation.revokedAt,
      );
    }
    return outcome.response;
  }

  /** One status change on the caller's transaction: row lock, update, audit, hooks, outbox event. */
  private async applyStatusChange(
    manager: EntityManager,
    params: {
      operatorId: string;
      normalizedAccountId: string;
      normalizedReason: string;
      correlationId: string;
      targetStatus: 'ACTIVE' | 'LOCKED';
      action: typeof ACCOUNT_LOCK_ACTION | typeof ACCOUNT_UNLOCK_ACTION;
      auditReason: AuditReason;
      revokeOwnerSessions: boolean;
      fourEyes?: boolean;
    },
  ): Promise<AccountStatusChangeOutcome | { pending: PendingApprovalDto }> {
    const {
      operatorId,
      normalizedAccountId,
      normalizedReason,
      correlationId,
      targetStatus,
      action,
      auditReason,
      revokeOwnerSessions,
    } = params;
    {
      const rows = await manager.query<LockedCustomerAccountRow[]>(
        SELECT_CUSTOMER_ACCOUNT_FOR_UPDATE_SQL,
        [normalizedAccountId],
      );
      const row = rows[0];
      if (!row) {
        throw new NotFoundException('Account not found');
      }
      if (
        params.fourEyes &&
        targetStatus === 'ACTIVE' &&
        row.status === 'LOCKED' &&
        (row.lockReason === null || INVESTIGATION_LOCK_REASONS.has(row.lockReason))
      ) {
        return { pending: await this.fileUnlock(manager, row.id.toLowerCase(), params) };
      }

      const canonicalAccountId = row.id.toLowerCase();
      const canonicalOwnerUserId = row.ownerUserId.toLowerCase();
      const canonicalOperatorId = operatorId.toLowerCase();
      const canonicalCorrelationId = correlationId.toLowerCase();
      const reasonFingerprint = fingerprintReason(normalizedReason);

      if (row.status === targetStatus) {
        await this.audit.record(manager, {
          actor: canonicalOperatorId,
          role: 'operator',
          action,
          outcome: 'SUCCESS',
          target: { type: 'account', id: canonicalAccountId },
          correlationId: canonicalCorrelationId,
          metadata: {
            id: reasonFingerprint,
            reason: auditReason,
          },
        });
        if (targetStatus === 'LOCKED') {
          await manager.query(UPDATE_LOCK_REASON_SQL, [canonicalAccountId, auditReason]);
          await this.lockHooks.run(manager, {
            accountId: canonicalAccountId,
            operatorId: canonicalOperatorId,
            reason: auditReason,
            correlationId: canonicalCorrelationId,
          });
        }
        return {
          response: {
            id: canonicalAccountId,
            type: row.type,
            status: row.status,
            updatedAt: row.updatedAt.toISOString(),
          },
        };
      }

      // The pg driver answers an UPDATE ... RETURNING as [rows, affectedCount], unlike a SELECT.
      const [updatedRows] = await manager.query<[{ updatedAt: Date }[], number]>(
        UPDATE_ACCOUNT_STATUS_SQL,
        [canonicalAccountId, targetStatus, targetStatus === 'LOCKED' ? auditReason : null],
      );
      const updatedAtIso = updatedRows[0].updatedAt.toISOString();

      const revokedAt = revokeOwnerSessions
        ? await this.identity.revokeSessions(manager, canonicalOwnerUserId)
        : undefined;

      await this.audit.record(manager, {
        actor: canonicalOperatorId,
        role: 'operator',
        action,
        outcome: 'SUCCESS',
        target: { type: 'account', id: canonicalAccountId },
        correlationId: canonicalCorrelationId,
        metadata: {
          id: reasonFingerprint,
          reason: auditReason,
        },
      });

      if (targetStatus === 'LOCKED') {
        await this.lockHooks.run(manager, {
          accountId: canonicalAccountId,
          operatorId: canonicalOperatorId,
          reason: auditReason,
          correlationId: canonicalCorrelationId,
        });
      }

      await this.outbox.add(manager, {
        eventId: randomUUID(),
        eventType: 'AccountStatusChanged',
        occurredAt: updatedAtIso,
        correlationId: canonicalCorrelationId,
        accountId: canonicalAccountId,
        ownerUserId: canonicalOwnerUserId,
        newStatus: targetStatus,
        changedByUserId: canonicalOperatorId,
      });

      return {
        response: {
          id: canonicalAccountId,
          type: row.type,
          status: targetStatus,
          updatedAt: updatedAtIso,
        },
        ...(revokedAt ? { revocation: { userId: canonicalOwnerUserId, revokedAt } } : {}),
      };
    }
  }

  /**
   * Maker-checker: files the unlock of an investigation lock for a second operator (or returns the request
   * already pending for this account), under the account's row lock. Nothing else changes.
   */
  private async fileUnlock(
    manager: EntityManager,
    accountId: string,
    params: {
      operatorId: string;
      normalizedReason: string;
      correlationId: string;
      auditReason: AuditReason;
    },
  ): Promise<PendingApprovalDto> {
    const maker = params.operatorId.toLowerCase();
    const request =
      (await this.approvals.pendingUnlock(manager, accountId)) ??
      (await this.approvals.insert(manager, {
        kind: 'UNLOCK',
        accountId,
        amount: null,
        reason: params.normalizedReason,
        makerUserId: maker,
      }));
    await this.audit.record(manager, {
      actor: maker,
      role: 'operator',
      action: 'approval.request',
      outcome: 'SUCCESS',
      target: { type: 'approval_request', id: request.id },
      correlationId: params.correlationId.toLowerCase(),
      metadata: { id: accountId, reason: params.auditReason },
    });
    return { status: 'PENDING_APPROVAL', approvalId: request.id };
  }
}
