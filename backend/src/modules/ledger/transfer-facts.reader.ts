import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';

export interface TransferFacts {
  id: string;
  type: 'TRANSFER' | 'DEPOSIT';
  status: 'COMPLETED' | 'REJECTED';
  /** Whole VND, decimal string. */
  amount: string;
  createdAt: Date;
  toAccountId: string | null;
  senderUserId: string | null;
  recipientUserId: string | null;
}

/**
 * One transfer and whose it is, on the caller's transaction, for modules that have to decide who may see
 * or dispute it. Read only; the caller does the deciding.
 */
@Injectable()
export class TransferFactsReader {
  async of(manager: EntityManager, id: string): Promise<TransferFacts | undefined> {
    const rows = await manager.query<TransferFacts[]>(
      `SELECT t.id, t.type, t.status, t.amount::text AS amount, t.created_at AS "createdAt",
              t.to_account_id AS "toAccountId", fc.user_id AS "senderUserId", tc.user_id AS "recipientUserId"
         FROM transfers t
         JOIN accounts fa ON fa.id = t.from_account_id
         LEFT JOIN customers fc ON fc.id = fa.customer_id
         LEFT JOIN accounts ta ON ta.id = t.to_account_id
         LEFT JOIN customers tc ON tc.id = ta.customer_id
        WHERE t.id = $1::uuid`,
      [id],
    );
    return rows[0];
  }
}
