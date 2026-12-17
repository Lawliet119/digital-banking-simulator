import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export interface AccountHolder {
  accountNumber: string;
  /** The customer's full name; `null` for the SYSTEM account, which has no customer. */
  ownerName: string | null;
}

/** Whether an account can be locked, and whose it is, for the staff's lock buttons. */
export interface AccountLockState {
  status: 'ACTIVE' | 'LOCKED';
  /** `null` for the SYSTEM account, which has no customer and cannot be locked. */
  customerId: string | null;
}

/**
 * Number and owner name of account ids, on the caller's transaction, for screens that name the
 * other side of a transfer. Callers decide whether the reader may see them: only show the
 * counterparty of a movement on the reader's own account. Read only, no row lock.
 */
@Injectable()
export class AccountHolderReader {
  /** The accounts of one user, oldest first. */
  async ownedBy(
    manager: EntityManager,
    userId: string,
  ): Promise<{ accountId: string; accountNumber: string }[]> {
    return manager.query(
      `SELECT a.id AS "accountId", a.account_number AS "accountNumber"
       FROM accounts a JOIN customers c ON c.id = a.customer_id
       WHERE c.user_id = $1::uuid ORDER BY a.created_at, a.id`,
      [userId],
    );
  }

  /** Ids with no account are left out of the map. `ids` are UUIDs read from the database. */
  async holdersOf(
    manager: EntityManager,
    ids: readonly string[],
  ): Promise<Map<string, AccountHolder>> {
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) return new Map();
    const rows: (AccountHolder & { id: string })[] = await manager.query(
      `SELECT a.id, a.account_number AS "accountNumber", c.full_name AS "ownerName"
       FROM accounts a LEFT JOIN customers c ON c.id = a.customer_id
       WHERE a.id = ANY($1::uuid[])`,
      [distinct],
    );
    return new Map(
      rows.map(row => [row.id, { accountNumber: row.accountNumber, ownerName: row.ownerName }]),
    );
  }

  /**
   * Last four ID digits of the owners, for staff screens only. Apart from `holdersOf` on purpose:
   * that one also feeds customer screens, and these digits must never ride along.
   */
  async idNumberLast4Of(
    manager: EntityManager,
    ids: readonly string[],
  ): Promise<Map<string, string | null>> {
    const rows: { id: string; last4: string | null }[] = await manager.query(
      `SELECT a.id, c.id_number_last4 AS "last4"
       FROM accounts a JOIN customers c ON c.id = a.customer_id
       WHERE a.id = ANY($1::uuid[])`,
      [[...new Set(ids)]],
    );
    return new Map(rows.map(row => [row.id, row.last4]));
  }

  /**
   * Status and owning customer of account ids, read only. Ids with no account are left out of the map.
   * Two accounts have the same owner when their `customerId` is the same, never when the names match.
   */
  async lockStateOf(
    manager: EntityManager,
    ids: readonly string[],
  ): Promise<Map<string, AccountLockState>> {
    const distinct = [...new Set(ids)];
    if (distinct.length === 0) return new Map();
    const rows: (AccountLockState & { id: string })[] = await manager.query(
      `SELECT id, status, customer_id AS "customerId" FROM accounts WHERE id = ANY($1::uuid[])`,
      [distinct],
    );
    return new Map(rows.map(row => [row.id, { status: row.status, customerId: row.customerId }]));
  }
}
