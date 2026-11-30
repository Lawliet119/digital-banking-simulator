import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BL-452 (ADR-17): the owner of a donation account gets one summary notice per minute at most
 * ("+N lượt ủng hộ, +X đ") instead of one notice per donation.
 *
 * - `notification_log.kind` gains `donations_received`. Its count, sum and window are columns, not
 *   text: the message stays a fixed sentence without amounts, like every notice (BR-13).
 * - A summary covers the donations credited (`pending_credits.settled_at`) in
 *   `(period_start, period_end]`; a unique (account, period_end) keeps two workers from writing
 *   the same window twice.
 * - `pending_credits_settled_idx` finds the credited rows by time; the existing index covers the
 *   unsettled rows only.
 * - The worker reads `customers (id, user_id)` to address the owner; nothing else of the customer.
 *
 * Plain CREATE INDEX and a validated CHECK inside the migration's transaction: donations wait on
 * `pending_credits` and notices on `notification_log` while they run. Dev and demo databases are
 * small; on a large one run it in a quiet window.
 */
export class AddDonationSummaryNotice1795000021000 implements MigrationInterface {
  name = 'AddDonationSummaryNotice1795000021000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.notification_log
      DROP CONSTRAINT notification_log_kind_check,
      ADD CONSTRAINT notification_log_kind_check
        CHECK (kind IN ('transfer_completed', 'account_status_changed', 'donations_received')),
      ADD COLUMN donation_count integer,
      ADD COLUMN donation_amount numeric(20, 0),
      ADD COLUMN period_start timestamptz,
      ADD COLUMN period_end timestamptz,
      ADD CONSTRAINT notification_log_donations_check CHECK (
        (kind = 'donations_received') = (
          donation_count IS NOT NULL AND donation_amount IS NOT NULL
          AND period_start IS NOT NULL AND period_end IS NOT NULL
        )
        AND (donation_count IS NULL OR donation_count > 0)
        AND (donation_amount IS NULL OR donation_amount > 0)
        AND (period_end IS NULL OR period_end > period_start)
      )`);
    await queryRunner.query(`CREATE UNIQUE INDEX notification_log_donation_window_key
      ON public.notification_log (account_id, period_end)
      WHERE kind = 'donations_received'`);
    await queryRunner.query(`CREATE INDEX pending_credits_settled_idx
      ON public.pending_credits (settled_at, account_id) INCLUDE (amount)
      WHERE settled_at IS NOT NULL`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
          GRANT SELECT (id, user_id) ON public.customers TO dbs_worker;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    // The summaries are the only record of these notices: refuse rather than drop them.
    const [{ summaries }] = (await queryRunner.query(
      "SELECT count(*)::int AS summaries FROM public.notification_log WHERE kind = 'donations_received'",
    )) as { summaries: number }[];
    if (summaries > 0) {
      throw new Error(
        `Refusing to revert AddDonationSummaryNotice: ${summaries} donation summaries exist`,
      );
    }
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
          REVOKE SELECT (id, user_id) ON public.customers FROM dbs_worker;
        END IF;
      END $$`);
    await queryRunner.query('DROP INDEX public.pending_credits_settled_idx');
    await queryRunner.query('DROP INDEX public.notification_log_donation_window_key');
    await queryRunner.query(`ALTER TABLE public.notification_log
      DROP CONSTRAINT notification_log_donations_check,
      DROP COLUMN period_end,
      DROP COLUMN period_start,
      DROP COLUMN donation_amount,
      DROP COLUMN donation_count,
      DROP CONSTRAINT notification_log_kind_check,
      ADD CONSTRAINT notification_log_kind_check
        CHECK (kind IN ('transfer_completed', 'account_status_changed'))`);
  }
}
