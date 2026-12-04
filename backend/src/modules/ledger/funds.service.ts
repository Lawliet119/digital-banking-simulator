import { Injectable, NotFoundException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { TransactionService } from '@database/transaction.service';
import { Clock } from '@common/clock';
import { FundDetailDto, FundListDto, FundMinuteDto, FundSummaryDto } from './funds.dto';

/** How long one task serves the same answer: the pages poll every 5 s, thousands may watch. */
export const FUNDS_CACHE_MS = 5000;
const CACHE_MAX_ENTRIES = 1000;
const MINUTES = 30;

/**
 * A transfer belongs to the drive of fund `f`: money that arrives outside it is received like any
 * other, but the "Quỹ" pages do not show it (ADR-17).
 */
const IN_DRIVE = `t.created_at >= COALESCE(f.funds_open_at, '-infinity')
  AND t.created_at < COALESCE(f.funds_available_at, 'infinity')`;

/**
 * The figures of a donation account, from the completed transfers it received (index
 * `transfers_received_completed_idx`). Donations are TRANSFER rows; deposits at the counter are
 * not donations. A transfer counts as soon as it is COMPLETED, before the worker credits it
 * (ADR-17), so the total runs ahead of the balance by about a second.
 */
const SUMMARY_SQL = `
SELECT f.id, f.account_number AS "accountNumber", c.full_name AS name, f.balance::text AS balance,
  COALESCE(s.total, 0)::text AS "totalReceived",
  COALESCE(s.n, 0)::int AS donations,
  COALESCE(s.last_minute, 0)::int AS "lastMinute",
  f.funds_open_at AS "opensAt", f.funds_available_at AS "availableAt"
FROM accounts f
JOIN customers c ON c.id = f.customer_id
LEFT JOIN LATERAL (
  SELECT sum(t.amount) AS total, count(*) AS n,
         count(*) FILTER (WHERE t.created_at >= clock_timestamp() - interval '1 minute') AS last_minute
  FROM transfers t
  WHERE t.to_account_id = f.id AND t.status = 'COMPLETED' AND t.type = 'TRANSFER'
    AND ${IN_DRIVE}
) s ON true
WHERE f.deferred_credit AND f.status = 'ACTIVE'`;

const PER_MINUTE_SQL = `
SELECT date_trunc('minute', t.created_at) AS minute, count(*)::int AS donations
FROM transfers t
JOIN accounts f ON f.id = t.to_account_id
WHERE t.to_account_id = $1 AND t.status = 'COMPLETED' AND t.type = 'TRANSFER' AND ${IN_DRIVE}
  AND t.created_at >= date_trunc('minute', clock_timestamp()) - interval '${MINUTES - 1} minutes'
GROUP BY 1 ORDER BY 1`;

// A donor who hid their name: the name is not even read out of the database.
const RECENT_SQL = `
SELECT CASE WHEN n.show_name IS FALSE THEN NULL ELSE c.full_name END AS name,
  (n.show_name IS FALSE) AS anonymous, n.message,
  t.amount::text AS amount, t.created_at AS at
FROM transfers t
JOIN accounts a ON a.id = t.from_account_id
JOIN customers c ON c.id = a.customer_id
JOIN accounts f ON f.id = t.to_account_id
LEFT JOIN donation_notes n ON n.transfer_id = t.id
WHERE t.to_account_id = $1 AND t.status = 'COMPLETED' AND t.type = 'TRANSFER' AND ${IN_DRIVE}
ORDER BY t.created_at DESC, t.id DESC
LIMIT 20`;

const PAYMENTS_SQL = `
SELECT c.full_name AS name, t.amount::text AS amount, t.created_at AS at
FROM transfers t
JOIN accounts a ON a.id = t.to_account_id
JOIN customers c ON c.id = a.customer_id
WHERE t.from_account_id = $1 AND t.status = 'COMPLETED' AND t.type = 'TRANSFER'
ORDER BY t.created_at DESC, t.id DESC
LIMIT 10`;

interface SummaryRow extends Omit<FundSummaryDto, 'opensAt' | 'availableAt'> {
  balance: string;
  opensAt: Date | null;
  availableAt: Date | null;
}

/**
 * A name as the "Quỹ" pages show a donor: the first and the last word, the rest hidden
 * ("Nguyễn ••• Anh"). One word keeps only that word. Never the account number.
 */
/** Shown instead of the masked name when the donor unticked "Hiện tên tôi" (`showName: false`). */
export const ANONYMOUS_DONOR = 'Người ủng hộ ẩn danh';

export function maskName(fullName: string | null): string {
  const words = (fullName ?? '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'Người ủng hộ';
  if (words.length === 1) return `${words[0]} •••`;
  return `${words[0]} ••• ${words[words.length - 1]}`;
}

/** 30 one-minute buckets ending with the current minute, oldest first; minutes with none are 0. */
export function fillMinutes(
  rows: { minute: Date; donations: number }[],
  now: Date,
): FundMinuteDto[] {
  const counts = new Map(rows.map(row => [row.minute.getTime(), row.donations]));
  const current = Math.floor(now.getTime() / 60000) * 60000;
  return Array.from({ length: MINUTES }, (_, i) => {
    const start = current - (MINUTES - 1 - i) * 60000;
    return { minute: new Date(start).toISOString(), donations: counts.get(start) ?? 0 };
  });
}

const summary = (row: SummaryRow): FundSummaryDto => ({
  id: row.id,
  accountNumber: row.accountNumber,
  name: row.name,
  totalReceived: row.totalReceived,
  donations: row.donations,
  lastMinute: row.lastMinute,
  opensAt: row.opensAt?.toISOString() ?? null,
  availableAt: row.availableAt?.toISOString() ?? null,
});

/**
 * ADR-17 UI: the "Quỹ" menu of the customer app. Read only, public figures of the accounts an
 * operator made donation accounts: totals and masked donor names, never a donor's account or
 * balance. Not audited (unlike a customer's own account reads): nothing here is private to anyone.
 * Each task caches an answer for 5 s; with thousands of viewers polling, the database sees at most
 * one query set per fund and task every 5 s.
 */
@Injectable()
export class FundsService {
  private readonly cache = new Map<string, { until: number; value: unknown }>();

  constructor(
    private readonly tx: TransactionService,
    private readonly clock: Clock,
  ) {}

  list(): Promise<FundListDto> {
    return this.cached('list', () =>
      this.tx.run(async manager => {
        const rows = await manager.query<SummaryRow[]>(
          `${SUMMARY_SQL} ORDER BY c.full_name, f.id LIMIT 50`,
        );
        return { items: rows.map(summary) };
      }),
    );
  }

  async detail(id: string): Promise<FundDetailDto> {
    const found = await this.cached(`fund:${id}`, () =>
      this.tx.run(async manager => this.read(manager, id)),
    );
    if (!found) throw new NotFoundException('Fund not found');
    return found;
  }

  private async read(manager: EntityManager, id: string): Promise<FundDetailDto | null> {
    const [row] = await manager.query<SummaryRow[]>(`${SUMMARY_SQL} AND f.id = $1::uuid`, [id]);
    if (!row) return null;
    const minutes = await manager.query<{ minute: Date; donations: number }[]>(PER_MINUTE_SQL, [
      id,
    ]);
    const recent = await manager.query<
      {
        name: string | null;
        anonymous: boolean;
        message: string | null;
        amount: string;
        at: Date;
      }[]
    >(RECENT_SQL, [id]);
    const payments = await manager.query<{ name: string | null; amount: string; at: Date }[]>(
      PAYMENTS_SQL,
      [id],
    );
    return {
      ...summary(row),
      balance: row.balance,
      perMinute: fillMinutes(minutes, this.clock.now()),
      recent: recent.map(r => ({
        donor: r.anonymous ? ANONYMOUS_DONOR : maskName(r.name),
        message: r.message,
        amount: r.amount,
        at: r.at.toISOString(),
      })),
      payments: payments.map(p => ({
        recipient: p.name ?? '',
        amount: p.amount,
        at: p.at.toISOString(),
      })),
    };
  }

  private async cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = this.clock.now().getTime();
    const hit = this.cache.get(key);
    if (hit && hit.until > now) return hit.value as T;
    const value = await load();
    if (this.cache.size >= CACHE_MAX_ENTRIES) this.cache.clear();
    this.cache.set(key, { until: now + FUNDS_CACHE_MS, value });
    return value;
  }
}
