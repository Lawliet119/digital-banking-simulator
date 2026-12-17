import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type ConfigType } from '@nestjs/config';
import { donationSummaryConfig } from '@config/donation-summary.config';
import { TransactionService } from '@database/transaction.service';
import { runsJob } from '@common/app-role/app-role';
import { safeErrorMetadata } from '@common/logging/logging.options';
import { PollingLoop } from '@common/utils/polling-loop';
import { AuditService } from '@modules/audit';

/** Fixed text, like every notice (BR-13): the count and the sum are columns, never text. */
export const DONATION_SUMMARY_MESSAGE = 'Tài khoản nhận ủng hộ của bạn vừa nhận thêm tiền';

/** One summary at a time across every worker; another worker that finds it taken skips the pass. */
const LOCK_SQL = "SELECT pg_try_advisory_xact_lock(hashtext('dbs:donation-summary')) AS ok";

/**
 * BL-452 (ADR-17): writes one `donations_received` notice per donation account for the donations
 * credited since its last summary, at most one per `$2` seconds per account.
 *
 * - A window is `(period_start, period_end]` over `pending_credits.settled_at`; it ends `$1`
 *   seconds ago, so a settlement transaction that stamped its rows a moment before committing is
 *   not passed over. The next window starts where the last one ended: no gap, no overlap.
 * - At most the last hour is looked at: after a longer worker outage the older donations are not
 *   summarized (the ledger and the fund page still have them).
 * - The account owner is read through `customers (id, user_id)`, the only columns the worker sees.
 */
export const DONATION_SUMMARY_SQL = `
WITH b AS (SELECT clock_timestamp() - make_interval(secs => $1::float8) AS cutoff),
funds AS (
  -- An account just credited, whatever its mode: only the last two minutes of credits are read. This branch is for
  -- a donation account just switched off; it assumes DONATION_SUMMARY_INTERVAL_MS (default 15 s) stays under that.
  SELECT p.account_id
  FROM pending_credits p, b
  WHERE p.settled_at > b.cutoff - interval '2 minutes' AND p.settled_at <= b.cutoff
  GROUP BY p.account_id
  UNION
  -- A donation account a stopped worker left behind: asked per account, stops at the first credit found.
  SELECT a.id
  FROM accounts a, b
  WHERE a.deferred_credit AND EXISTS (
    SELECT 1 FROM pending_credits p
    WHERE p.account_id = a.id AND p.settled_at > b.cutoff - interval '1 hour' AND p.settled_at <= b.cutoff
  )
),
win AS (
  SELECT f.account_id, GREATEST(l.period_end, b.cutoff - interval '1 hour') AS period_start,
         b.cutoff AS period_end
  FROM funds f
  CROSS JOIN b
  LEFT JOIN LATERAL (
    SELECT n.period_end FROM notification_log n
    WHERE n.kind = 'donations_received' AND n.account_id = f.account_id
    ORDER BY n.period_end DESC
    LIMIT 1
  ) l ON true
  WHERE l.period_end IS NULL OR l.period_end <= b.cutoff - make_interval(secs => $2::float8)
),
agg AS (
  -- Per account, so the index reads the rows of its window only (joined, the planner read every credit ever made).
  SELECT w.account_id, w.period_start, w.period_end, s.n, s.total
  FROM win w
  CROSS JOIN LATERAL (
    SELECT count(*)::int AS n, sum(p.amount) AS total
    FROM pending_credits p
    WHERE p.account_id = w.account_id AND p.settled_at > w.period_start AND p.settled_at <= w.period_end
  ) s
  WHERE s.n > 0
)
INSERT INTO notification_log (event_id, kind, user_id, message, correlation_id, occurred_at,
  account_id, direction, donation_count, donation_amount, period_start, period_end)
SELECT gen_random_uuid(), 'donations_received', c.user_id, $3, gen_random_uuid(), agg.period_end,
  agg.account_id, 'CREDIT', agg.n, agg.total, agg.period_start, agg.period_end
FROM agg
JOIN accounts a ON a.id = agg.account_id
JOIN customers c ON c.id = a.customer_id
ON CONFLICT DO NOTHING
RETURNING account_id AS "accountId", correlation_id AS "correlationId"`;

/** At most one summary a minute per account (the BL-452 acceptance: ≤ 1 notice/minute at 300/s). */
export const DONATION_SUMMARY_MIN_GAP_SECONDS = 60;
/** How far behind now a window ends; a settlement commits in milliseconds. */
export const DONATION_SUMMARY_SETTLE_MARGIN_SECONDS = 10;

/**
 * BL-452: one summary notice a minute for the owner of a donation account, instead of one notice
 * per donation (the consumer no longer writes those, see `noticesFor`). Worker only. Each notice is
 * audited like the consumer's (`notification.sent`, count only), in the same transaction.
 */
@Injectable()
export class DonationSummaryService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger(DonationSummaryService.name);
  private readonly loop = new PollingLoop(
    async () => {
      await this.summarizeOnce();
      return this.config.intervalMs;
    },
    error => this.logger.error(safeErrorMetadata(error), 'Donation summary failed'),
  );

  constructor(
    private readonly tx: TransactionService,
    private readonly audit: AuditService,
    @Inject(donationSummaryConfig.KEY)
    private readonly config: ConfigType<typeof donationSummaryConfig>,
  ) {}

  onApplicationBootstrap(): void {
    if (!runsJob('core')) return;
    this.loop.start();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.loop.stop();
  }

  /**
   * One pass; returns how many summaries were written. Exposed for tests, which may shorten the
   * margin and the gap (both in seconds).
   */
  async summarizeOnce(
    options: { marginSeconds?: number; minGapSeconds?: number } = {},
  ): Promise<number> {
    const margin = options.marginSeconds ?? DONATION_SUMMARY_SETTLE_MARGIN_SECONDS;
    const gap = options.minGapSeconds ?? DONATION_SUMMARY_MIN_GAP_SECONDS;
    return this.tx.run(
      async manager => {
        const [lock] = await manager.query<{ ok: boolean }[]>(LOCK_SQL);
        if (!lock.ok) return 0;
        const written = await manager.query<{ accountId: string; correlationId: string }[]>(
          DONATION_SUMMARY_SQL,
          [margin, gap, DONATION_SUMMARY_MESSAGE],
        );
        for (const row of written) {
          await this.audit.record(manager, {
            actor: null,
            role: 'worker',
            action: 'notification.sent',
            outcome: 'SUCCESS',
            target: { type: 'account', id: row.accountId },
            correlationId: row.correlationId,
            // Like the consumer: how many notices were written (one), never the amounts.
            metadata: { count: 1 },
          });
        }
        return written.length;
      },
      { statementTimeoutMs: 10_000, maxRetries: 0 },
    );
  }
}
