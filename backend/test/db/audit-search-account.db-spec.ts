import { randomUUID } from 'node:crypto';
import { AuditSearchService } from '../../src/modules/audit/audit-search.service';
import { parseAuditSearchQuery } from '../../src/modules/audit/audit-search.query';
import {
  createAuditSearchFixture,
  SEARCH_FIXTURE as F,
  type AuditSearchFixture,
} from '../support/audit-search-fixtures';
import { TransferFixture } from '../support/transfer-facts-fixture';

describe('Audit search by account number and outcome on real PostgreSQL', () => {
  let fixture: AuditSearchFixture;
  let service: AuditSearchService;
  let numbers: string[];
  let ids: Record<
    'lock' | 'sent' | 'rejected' | 'deposit' | 'review' | 'other' | 'invalid',
    string
  >;

  beforeAll(async () => {
    fixture = await createAuditSearchFixture();
    service = new AuditSearchService(fixture.transactions, fixture.audit);
    const transfers = new TransferFixture(fixture.source);
    const [mine, peer, third] = await transfers.accounts(3);
    const rows = await fixture.source.query<{ n: string }[]>(
      `SELECT a.account_number AS n FROM unnest($1::uuid[]) WITH ORDINALITY w(id, o)
       JOIN accounts a ON a.id = w.id ORDER BY w.o`,
      [[mine, peer, third]],
    );
    numbers = rows.map(row => row.n);
    const at = '2026-11-05T03:00:00.000000Z';
    const sent = await transfers.transfer({ from: mine, to: peer, at });
    const rejected = await transfers.transfer({ from: mine, to: third, at, status: 'REJECTED' });
    const deposit = await transfers.transfer({ from: third, to: mine, at, type: 'DEPOSIT' });
    const other = await transfers.transfer({ from: peer, to: third, at });
    const add = async (type: string, id: string, outcome = 'SUCCESS') => {
      const [row] = await fixture.source.query<{ id: string }[]>(
        `INSERT INTO audit_log(actor_role,action,outcome,target_type,target_id,correlation_id)
         VALUES('operator','test.account',$1,$2,$3,$4) RETURNING id::text`,
        [outcome, type, id, randomUUID()],
      );
      return row.id;
    };
    ids = {
      lock: await add('account', mine),
      sent: await add('transfer', sent.id),
      rejected: await add('transfer', rejected.id, 'REJECTED'),
      deposit: await add('transfer', deposit.id),
      review: await add('fraud_flag', sent.id),
      other: await add('transfer', other.id),
      invalid: await add('account', 'invalid', 'DENIED'),
    };
  });
  afterAll(async () => {
    await fixture?.close();
  });

  const search = (raw: Record<string, string>) =>
    service.search(parseAuditSearchQuery(raw), {
      userId: F.auditorUserId,
      correlationId: randomUUID(),
    });
  const found = async (raw: Record<string, string>) =>
    (await search(raw)).entries.map(entry => entry.id).sort();

  it('finds the account itself and every transfer, deposit and flag it takes part in', async () => {
    expect(await found({ accountNumber: numbers[0] })).toEqual(
      [ids.lock, ids.sent, ids.rejected, ids.deposit, ids.review].sort(),
    );
    expect(await found({ accountNumber: numbers[1] })).toEqual(
      [ids.sent, ids.review, ids.other].sort(),
    );
  });

  it('filters by outcome, alone and with an account', async () => {
    expect(await found({ outcome: 'REJECTED' })).toEqual([ids.rejected]);
    expect(await found({ outcome: 'DENIED' })).toEqual([ids.invalid]);
    expect(await found({ accountNumber: numbers[0], outcome: 'REJECTED' })).toEqual([ids.rejected]);
    expect(await found({ accountNumber: numbers[1], outcome: 'REJECTED' })).toEqual([]);
  });

  it('pages through an account without repeating or losing a row', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await search({
        accountNumber: numbers[0],
        limit: '2',
        ...(cursor === null ? {} : { cursor }),
      });
      seen.push(...page.entries.map(entry => entry.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
  });

  it('returns nothing for an unknown account, and still records the lookup', async () => {
    const correlationId = randomUUID();
    const page = await service.search(parseAuditSearchQuery({ accountNumber: '999999999999' }), {
      userId: F.auditorUserId,
      correlationId,
    });
    expect(page).toEqual({ entries: [], nextCursor: null });
    const [{ n }] = await fixture.source.query<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'audit.search' AND correlation_id = $1`,
      [correlationId],
    );
    expect(n).toBe(1);
  });

  it('works with the rights of dbs_api', async () => {
    await fixture.transactions.run(async manager => {
      await manager.query('SET LOCAL ROLE dbs_api');
      const inner = new AuditSearchService(
        { run: (fn: (m: typeof manager) => Promise<unknown>) => fn(manager) } as never,
        fixture.audit,
      );
      const page = await inner.search(parseAuditSearchQuery({ accountNumber: numbers[0] }), {
        userId: F.auditorUserId,
        correlationId: randomUUID(),
      });
      expect(page.entries).toHaveLength(5);
    });
  });
});
