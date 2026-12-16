import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { AuditReason, AuditService } from '@modules/audit';
import { IdentityService } from '@modules/identity';
import { OutboxWriter } from '@modules/outbox';
import { AccountLockHooks } from './account-lock-hooks';

export type ReviewLockResult = { ok: true } | { ok: false; errorCode: string };

interface ReviewLockParams {
  accountNumber: string;
  /** The workflow run that takes, or already holds, the review lock. */
  instanceId: string;
  /** `users.id` of the operator the audit line names: the maker, then the checker. */
  actor: string;
  correlationId: string;
}

interface AccountRow {
  id: string;
  status: 'ACTIVE' | 'LOCKED';
  lockReason: string | null;
  reviewInstanceId: string | null;
  ownerUserId: string;
}

const SELECT_FOR_UPDATE_SQL = `
SELECT a.id, a.status, a.lock_reason AS "lockReason", a.review_instance_id AS "reviewInstanceId",
       c.user_id AS "ownerUserId"
  FROM accounts a
  JOIN customers c ON c.id = a.customer_id
 WHERE a.account_number = $1
   FOR NO KEY UPDATE OF a`;

const UPDATE_SQL = `
UPDATE accounts
   SET status = $2, lock_reason = $3, review_instance_id = $4::uuid, updated_at = clock_timestamp()
 WHERE id = $1::uuid
RETURNING updated_at AS "updatedAt"`;

const refused = (errorCode: string): ReviewLockResult => ({ ok: false, errorCode });

/**
 * The only writer of a customer account's lock (ADR-26), called by the three `fraud-review` actions on the
 * engine's transaction. A review lock is taken on an ACTIVE account and ends in exactly one of two ways, both
 * only by the run that took it: permanent (`CONFIRMED_FRAUD`) or lifted. A refusal writes nothing.
 */
@Injectable()
export class AccountReviewLockService {
  constructor(
    private readonly identity: IdentityService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxWriter,
    private readonly lockHooks: AccountLockHooks,
  ) {}

  /** Freezes the account and revokes its owner's sessions; the flags stay open. */
  async review(
    manager: EntityManager,
    params: ReviewLockParams & { afterCommit: (effect: () => Promise<void>) => void },
  ): Promise<ReviewLockResult> {
    const row = await this.lockRow(manager, params.accountNumber);
    if (!row) return refused('ACCOUNT_NOT_FOUND');
    if (row.status !== 'ACTIVE') return refused('ACCOUNT_ALREADY_LOCKED');

    const occurredAt = await this.update(manager, row.id, [
      'LOCKED',
      'UNDER_REVIEW',
      params.instanceId,
    ]);
    const revokedAt = await this.identity.revokeSessions(manager, row.ownerUserId);
    params.afterCommit(() => this.identity.publishRevocation(row.ownerUserId, revokedAt));
    await this.record(manager, row.id, params, 'account.lock', AuditReason.UNDER_REVIEW);
    await this.announce(manager, row, params, 'LOCKED', occurredAt);
    return { ok: true };
  }

  /** Makes the run's review lock permanent and closes the account's open flags. */
  async confirm(manager: EntityManager, params: ReviewLockParams): Promise<ReviewLockResult> {
    const row = await this.lockRow(manager, params.accountNumber);
    if (!row) return refused('ACCOUNT_NOT_FOUND');
    if (!this.heldBy(row, params.instanceId)) return refused('ACCOUNT_NOT_UNDER_REVIEW');

    await this.update(manager, row.id, ['LOCKED', 'CONFIRMED_FRAUD', null]);
    await this.record(manager, row.id, params, 'account.lock', AuditReason.CONFIRMED_FRAUD);
    await this.lockHooks.run(manager, {
      accountId: row.id,
      operatorId: params.actor,
      reason: AuditReason.CONFIRMED_FRAUD,
      correlationId: params.correlationId,
    });
    return { ok: true };
  }

  /** Lifts the run's review lock. The flags stay as they are. */
  async release(manager: EntityManager, params: ReviewLockParams): Promise<ReviewLockResult> {
    const row = await this.lockRow(manager, params.accountNumber);
    if (!row) return refused('ACCOUNT_NOT_FOUND');
    if (!this.heldBy(row, params.instanceId)) return refused('ACCOUNT_NOT_UNDER_REVIEW');

    const occurredAt = await this.update(manager, row.id, ['ACTIVE', null, null]);
    await this.record(manager, row.id, params, 'account.unlock', AuditReason.OPERATOR_UNLOCK);
    await this.announce(manager, row, params, 'ACTIVE', occurredAt);
    return { ok: true };
  }

  async holdsReviewLock(manager: EntityManager, instanceId: string): Promise<boolean> {
    const rows = await manager.query<unknown[]>(
      'SELECT 1 FROM accounts WHERE review_instance_id = $1::uuid LIMIT 1',
      [instanceId],
    );
    return rows.length > 0;
  }

  private heldBy(row: AccountRow, instanceId: string): boolean {
    return (
      row.status === 'LOCKED' &&
      row.lockReason === 'UNDER_REVIEW' &&
      row.reviewInstanceId === instanceId.toLowerCase()
    );
  }

  private async lockRow(
    manager: EntityManager,
    accountNumber: string,
  ): Promise<AccountRow | undefined> {
    const rows = await manager.query<AccountRow[]>(SELECT_FOR_UPDATE_SQL, [accountNumber]);
    return rows[0];
  }

  private async update(
    manager: EntityManager,
    accountId: string,
    [status, reason, instanceId]: [string, string | null, string | null],
  ): Promise<Date> {
    // The pg driver answers an UPDATE ... RETURNING as [rows, affectedCount], unlike a SELECT.
    const [rows] = await manager.query<[{ updatedAt: Date }[], number]>(UPDATE_SQL, [
      accountId,
      status,
      reason,
      instanceId,
    ]);
    return rows[0].updatedAt;
  }

  private record(
    manager: EntityManager,
    accountId: string,
    params: ReviewLockParams,
    action: 'account.lock' | 'account.unlock',
    reason: AuditReason,
  ): Promise<void> {
    return this.audit.record(manager, {
      actor: params.actor,
      role: 'operator',
      action,
      outcome: 'SUCCESS',
      target: { type: 'account', id: accountId },
      correlationId: params.correlationId,
      metadata: { id: params.instanceId, reason },
    });
  }

  /** The event carries the new status only, never why (BR-13). */
  private announce(
    manager: EntityManager,
    row: AccountRow,
    params: ReviewLockParams,
    newStatus: 'ACTIVE' | 'LOCKED',
    occurredAt: Date,
  ): Promise<void> {
    return this.outbox.add(manager, {
      eventId: randomUUID(),
      eventType: 'AccountStatusChanged',
      occurredAt: occurredAt.toISOString(),
      correlationId: params.correlationId.toLowerCase(),
      accountId: row.id,
      ownerUserId: row.ownerUserId,
      newStatus,
      changedByUserId: params.actor.toLowerCase(),
    });
  }
}
