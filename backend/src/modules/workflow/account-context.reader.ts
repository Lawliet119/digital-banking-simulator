import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { accountIdByNumber, AccountHolderReader, AccountNumberReader } from '@modules/accounts';
import { TransferFactsReader } from '@modules/ledger';
import { maskedOwner } from '@common/pii';
import type { AccountContextDto, TaskReviewDto, TaskTransferDto } from './workflow.dto';

const LIST_LIMIT = 20;
const TRANSACTION_LIMIT = 10;

/** The flags on movements of the account $1, whichever side of the transfer it was on. */
const FLAGS_OF = `FROM fraud_flags f JOIN transfers t ON t.id = f.transfer_id
  WHERE (t.from_account_id = $1::uuid OR t.to_account_id = $1::uuid)`;
/** The money-laundering alerts the account $1 is part of. An alert's review is a row of its own. */
const ALERTS_OF = `FROM graph_alerts g LEFT JOIN graph_alert_reviews r ON r.alert_id = g.id
  WHERE $1::uuid = ANY(g.accounts)`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A positive bigint id that fits `graph_alerts.id`. */
const ALERT_ID = /^[1-9][0-9]{0,17}$/;

/**
 * What a staff member working on a workflow may know about the account it names: the holder (masked like
 * every staff screen, ADR-22), its fraud flags and money-laundering alerts and, for the checker, its money.
 * Read only, on the caller's transaction.
 */
@Injectable()
export class AccountContextReader {
  constructor(
    private readonly holders: AccountHolderReader,
    private readonly accountNumbers: AccountNumberReader,
    private readonly transfers: TransferFactsReader,
  ) {}

  /** The transfer a customer's request is about, the recipient masked like every staff screen. */
  async transfer(manager: EntityManager, transferId: string): Promise<TaskTransferDto | null> {
    const facts = await this.transfers.of(manager, transferId);
    if (!facts) return null;
    const to = facts.toAccountId;
    const holder = to ? (await this.holders.holdersOf(manager, [to])).get(to) : undefined;
    const numbers = to ? await this.accountNumbers.numbersOf(manager, [to]) : undefined;
    const [flag] = await manager.query<{ riskLevel: string }[]>(
      `SELECT risk_level AS "riskLevel" FROM fraud_flags WHERE transfer_id = $1::uuid LIMIT 1`,
      [transferId],
    );
    return {
      transferId: facts.id,
      amount: facts.amount,
      createdAt: facts.createdAt.toISOString(),
      status: facts.status,
      recipientAccountNumber: (to && numbers?.get(to)) || null,
      recipientName: maskedOwner(holder?.ownerName),
      fraudRiskLevel: flag?.riskLevel ?? null,
    };
  }

  async context(manager: EntityManager, accountNumber: string): Promise<AccountContextDto> {
    const id = await accountIdByNumber(manager, accountNumber);
    if (!id) return { ownerName: null, fraudFlags: [], graphAlerts: [] };
    const holder = (await this.holders.holdersOf(manager, [id])).get(id);
    return {
      ownerName: maskedOwner(holder?.ownerName),
      ...(await this.risk(manager, id)),
    };
  }

  async review(manager: EntityManager, accountNumber: string): Promise<TaskReviewDto | null> {
    const id = await accountIdByNumber(manager, accountNumber);
    if (!id) return null;
    const [account] = await manager.query<{ balance: string }[]>(
      `SELECT balance::text AS balance FROM accounts WHERE id = $1::uuid`,
      [id],
    );
    const transactions = await manager.query<
      {
        type: string;
        direction: string;
        amount: string;
        note: string | null;
        createdAt: Date;
      }[]
    >(
      `SELECT t.type, e.direction, e.amount::text AS amount, n.message AS note, e.created_at AS "createdAt"
         FROM ledger_entries e JOIN transfers t ON t.id = e.transfer_id
         LEFT JOIN donation_notes n ON n.transfer_id = t.id
        WHERE e.account_id = $1::uuid
        ORDER BY e.created_at DESC, e.id DESC LIMIT $2`,
      [id, TRANSACTION_LIMIT],
    );
    return {
      balance: account.balance,
      transactions: transactions.map(row => ({ ...row, createdAt: row.createdAt.toISOString() })),
      ...(await this.risk(manager, id)),
    };
  }

  /** Whether `value` names a fraud flag (by transfer id) or an alert of this very account. */
  async refersTo(
    manager: EntityManager,
    kind: 'fraud_flag' | 'graph_alert',
    value: string,
    accountNumber: string,
  ): Promise<boolean> {
    if (!(kind === 'fraud_flag' ? UUID : ALERT_ID).test(value)) return false;
    const id = await accountIdByNumber(manager, accountNumber);
    if (!id) return false;
    const rows = await manager.query<unknown[]>(
      kind === 'fraud_flag'
        ? `SELECT 1 ${FLAGS_OF} AND f.transfer_id = $2::uuid`
        : `SELECT 1 ${ALERTS_OF} AND g.id = $2::bigint`,
      [id, value],
    );
    return rows.length > 0;
  }

  private async risk(
    manager: EntityManager,
    id: string,
  ): Promise<Pick<AccountContextDto, 'fraudFlags' | 'graphAlerts'>> {
    const flags = await manager.query<
      { id: string; riskLevel: string; status: string; createdAt: Date }[]
    >(
      `SELECT f.transfer_id AS id, f.risk_level AS "riskLevel", f.review_status AS status,
              f.created_at AS "createdAt" ${FLAGS_OF}
        ORDER BY f.created_at DESC, f.transfer_id LIMIT $2`,
      [id, LIST_LIMIT],
    );
    const alerts = await manager.query<
      { id: string; pattern: string; status: string; detectedAt: Date }[]
    >(
      `SELECT g.id::text AS id, g.pattern, coalesce(r.status, g.status) AS status,
              g.detected_at AS "detectedAt" ${ALERTS_OF}
        ORDER BY g.detected_at DESC, g.id DESC LIMIT $2`,
      [id, LIST_LIMIT],
    );
    return {
      fraudFlags: flags.map(row => ({ ...row, createdAt: row.createdAt.toISOString() })),
      graphAlerts: alerts.map(row => ({ ...row, detectedAt: row.detectedAt.toISOString() })),
    };
  }
}
