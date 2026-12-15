import type { EntityManager } from 'typeorm';
import { AuditReason, type AuditService, type FlagClosedBy } from '@modules/audit';
import { transferCorrelationId } from '@modules/ledger';

export type FlagDecision = 'CONFIRMED_FRAUD' | 'FALSE_POSITIVE';

/** Which open flags to close: those of one account (sender or receiver), or those of some transfers. */
export type FlagScope = { accountId: string } | { transferIds: readonly string[] };

/**
 * The OPEN flags a lock of an account closes: every flag on a transfer the account sent or received, any time
 * (ML M10). `match` is the comparison with the account id(s), e.g. `= $4::uuid` or `= ANY($1::uuid[])`. The
 * lock preview (BL-469) counts with the same predicate, so it shows exactly what a lock will close.
 */
export function openFlagsOfAccountsWhere(match: string): string {
  return `f.review_status = 'OPEN' AND (t.from_account_id ${match} OR t.to_account_id ${match})`;
}

const SET = `review_status = $1, reviewed_by = $2, reviewed_at = clock_timestamp(), review_note = $3,
  closed_by_action = $5`;

/**
 * Closes the OPEN flags of a scope with one decision, as a review by `actor` would (ML M10: a lock for a
 * confirmed fraud, or a graph alert dismissed). Each closed flag gets the same `fraud_flag.review` audit
 * line as a review from its page, filed under the transfer's own chain code. A flag already reviewed is
 * left as it is. `closedBy` is stored on the flag and in the audit line (BL-467), so a retraining can tell
 * these automatic conclusions from a review of the one flag. Runs in the caller's transaction; returns the transfer ids closed, in order.
 */
export async function closeOpenFlags(
  manager: EntityManager,
  audit: AuditService,
  scope: FlagScope,
  input: {
    decision: FlagDecision;
    closedBy: Exclude<FlagClosedBy, 'REVIEW'>;
    actor: string;
    requestCorrelationId: string;
    note: string | null;
  },
): Promise<string[]> {
  const base = [input.decision, input.actor, input.note];
  // $4 is the scope, $5 the closing action.
  // RETURNING is required: TypeORM PostgreSQL UPDATE returns [rows, affectedCount].
  const [rows] =
    'accountId' in scope
      ? await manager.query<[{ transfer_id: string }[], number]>(
          `UPDATE fraud_flags f SET ${SET}
             FROM transfers t
            WHERE t.id = f.transfer_id AND ${openFlagsOfAccountsWhere('= $4::uuid')}
            RETURNING f.transfer_id::text AS transfer_id`,
          [...base, scope.accountId, input.closedBy],
        )
      : scope.transferIds.length === 0
        ? [[] as { transfer_id: string }[], 0]
        : await manager.query<[{ transfer_id: string }[], number]>(
            `UPDATE fraud_flags SET ${SET}
              WHERE review_status = 'OPEN' AND transfer_id = ANY($4::uuid[])
              RETURNING transfer_id::text AS transfer_id`,
            [...base, scope.transferIds, input.closedBy],
          );
  const closed = rows.map(row => row.transfer_id).sort();
  for (const transferId of closed) {
    const chainCode = await transferCorrelationId(manager, transferId);
    if (!chainCode) throw new Error('Transfer of a closed flag has no correlationId');
    await audit.record(manager, {
      actor: input.actor,
      role: 'operator',
      action: 'fraud_flag.review',
      outcome: 'SUCCESS',
      target: { type: 'fraud_flag', id: transferId },
      correlationId: chainCode,
      metadata: {
        reason:
          input.decision === 'CONFIRMED_FRAUD'
            ? AuditReason.CONFIRMED_FRAUD
            : AuditReason.FRAUD_FALSE_POSITIVE,
        id: input.requestCorrelationId,
        closedBy: input.closedBy,
      },
    });
  }
  return closed;
}

/**
 * BL-474: when a ring is unlocked, the flags its fraud locks closed go back to OPEN: every flag closed by an
 * account lock (`closed_by_action = 'ACCOUNT_LOCK'`) that touches one of `accountIds`, unless an account of
 * the transfer is still LOCKED for fraud (`CONFIRMED_FRAUD`, or a lock from before `lock_reason`): that lock
 * still stands behind the conclusion. A flag an operator reviewed (`REVIEW`) or a dismissed ring closed
 * (`RING_DISMISS`) is never touched. The review columns go back to NULL (the CHECKs on `fraud_flags` need
 * it), and each reopened flag gets one `fraud_flag.reopen` audit line. Returns the reopened transfer ids.
 */
export async function reopenLockClosedFlags(
  manager: EntityManager,
  audit: AuditService,
  accountIds: readonly string[],
  input: { actor: string; correlationId: string },
): Promise<string[]> {
  const [rows] = await manager.query<[{ transfer_id: string }[], number]>(
    `UPDATE public.fraud_flags f
        SET review_status = 'OPEN', reviewed_by = NULL, reviewed_at = NULL, review_note = NULL,
            closed_by_action = NULL
       FROM public.transfers t
      WHERE t.id = f.transfer_id
        AND f.closed_by_action = 'ACCOUNT_LOCK'
        AND (t.from_account_id = ANY($1::uuid[]) OR t.to_account_id = ANY($1::uuid[]))
        AND NOT EXISTS (
          SELECT 1 FROM public.accounts x
           WHERE x.id IN (t.from_account_id, t.to_account_id)
             AND x.status = 'LOCKED'
             AND (x.lock_reason IS NULL OR x.lock_reason = 'CONFIRMED_FRAUD'))
      RETURNING f.transfer_id::text AS transfer_id`,
    [accountIds],
  );
  const reopened = rows.map(row => row.transfer_id).sort();
  for (const transferId of reopened) {
    await audit.record(manager, {
      actor: input.actor,
      role: 'operator',
      action: 'fraud_flag.reopen',
      outcome: 'SUCCESS',
      target: { type: 'fraud_flag', id: transferId },
      correlationId: input.correlationId,
      metadata: { closedBy: 'ACCOUNT_LOCK' },
    });
  }
  return reopened;
}
