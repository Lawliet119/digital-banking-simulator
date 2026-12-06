import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `fraud_flags.closed_by_action` (report đánh giá ML M10 P6, BL-467): how a flag left OPEN.
 * - `REVIEW`: an operator reviewed this one flag from its page.
 * - `ACCOUNT_LOCK`: an account of the transfer was locked for `CONFIRMED_FRAUD` (ML M10, `FraudLockListener`).
 * - `RING_DISMISS`: the graph alert of the transfer was dismissed (ML M10).
 *
 * The two automatic closings are conclusions about an account or a ring, not about the transfer, so a
 * retraining that reads review labels must be able to leave them out (ADR-21). Rows closed before this
 * migration keep NULL: their way of closing is not known, and nothing is backfilled. An OPEN flag has no
 * value; a reopened flag (BL-474) goes back to NULL with the other review columns.
 *
 * Nullable with no default: adding it rewrites nothing. `dbs_api` writes it with the review columns, as a
 * column grant like theirs (1793664000000).
 */
export class AddFlagClosedByAction1795000038000 implements MigrationInterface {
  name = 'AddFlagClosedByAction1795000038000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      ADD COLUMN closed_by_action text,
      ADD CONSTRAINT fraud_flags_closed_by_action_check
        CHECK (closed_by_action IN ('REVIEW', 'ACCOUNT_LOCK', 'RING_DISMISS')),
      ADD CONSTRAINT fraud_flags_closed_by_action_open_check
        CHECK (review_status <> 'OPEN' OR closed_by_action IS NULL)`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT UPDATE (closed_by_action) ON public.fraud_flags TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      DROP CONSTRAINT fraud_flags_closed_by_action_open_check,
      DROP CONSTRAINT fraud_flags_closed_by_action_check,
      DROP COLUMN closed_by_action`);
  }
}
