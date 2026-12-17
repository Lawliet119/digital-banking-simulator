import { Injectable, NotFoundException } from '@nestjs/common';
import { TransactionService } from '@database/transaction.service';
import { maskName } from '@common/pii';
import { AuditService } from '@modules/audit';
import {
  OperatorAccountDto,
  OperatorAccountSearchDto,
  OwnerNameRevealDto,
} from './operator-account-search.dto';
import { parseAccountUuid } from './operator-account-status.dto';
import {
  buildSearchSql,
  fingerprintTerm,
  type ParsedSearch,
} from './operator-account-search.query';

export const SEARCH_ACTION = 'operator.account.search';

@Injectable()
export class OperatorAccountSearchService {
  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
  ) {}

  /**
   * P3: staff screens show a masked name; this is the one way to the full name. The audit row
   * (`pii.reveal`, target = the account) is written in the same transaction, so no name leaves unrecorded.
   * Same answer for an unknown account and for the SYSTEM account (no customer): 404.
   */
  reveal(
    operatorId: string,
    rawAccountId: string,
    correlationId: string,
  ): Promise<OwnerNameRevealDto> {
    const accountId = parseAccountUuid(rawAccountId);
    return this.tx.run(async manager => {
      const [row]: { ownerName: string }[] = await manager.query(
        `SELECT c.full_name AS "ownerName" FROM accounts a JOIN customers c ON c.id = a.customer_id
         WHERE a.id = $1::uuid`,
        [accountId],
      );
      if (!row) throw new NotFoundException('Account not found');
      await this.audit.record(manager, {
        actor: operatorId,
        role: 'operator',
        action: 'pii.reveal',
        outcome: 'SUCCESS',
        target: { type: 'account', id: accountId },
        correlationId,
      });
      return { accountId, ownerName: row.ownerName };
    });
  }

  /**
   * FR-ACC-04 / BR-10. The lookup and its audit row are one transaction: the operator gets no data
   * from a lookup that could not be recorded. The row keeps who looked (actor), how many accounts
   * came back and what was asked for as an account id (a UUID) or, for a name, only a SHA-256
   * fingerprint: the audit log never stores a customer's name (`audit-metadata.guard.ts`).
   */
  search(
    operatorId: string,
    search: ParsedSearch,
    correlationId: string,
  ): Promise<OperatorAccountSearchDto> {
    return this.tx.run(async manager => {
      const { sql, parameters } = buildSearchSql(search);
      const rows: (Omit<OperatorAccountDto, 'fundsOpenAt' | 'fundsAvailableAt'> & {
        fundsOpenAt: Date | null;
        fundsAvailableAt: Date | null;
      })[] = await manager.query(sql, parameters);
      // Copy field by field: only what is named here can leave the service.
      const items = rows.map(row => ({
        id: row.id,
        accountNumber: row.accountNumber,
        type: row.type,
        status: row.status,
        ownerName: maskName(row.ownerName, 'Khách hàng'),
        idNumberLast4: row.idNumberLast4,
        donationAccount: row.donationAccount,
        fundsOpenAt: row.fundsOpenAt?.toISOString() ?? null,
        fundsAvailableAt: row.fundsAvailableAt?.toISOString() ?? null,
      }));
      await this.audit.record(manager, {
        actor: operatorId,
        role: 'operator',
        action: SEARCH_ACTION,
        outcome: 'SUCCESS',
        target:
          search.kind === 'id'
            ? { type: 'account', id: search.term }
            : { type: 'account_search', id: fingerprintTerm(search.term) },
        correlationId,
        metadata: { count: items.length },
      });
      return { items };
    });
  }
}
