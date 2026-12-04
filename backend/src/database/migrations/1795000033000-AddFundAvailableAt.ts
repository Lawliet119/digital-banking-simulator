import type { MigrationInterface, QueryRunner } from 'typeorm';

const OLD_REASONS = `'ACCOUNT_NOT_ACTIVE', 'LIMIT_PER_TX_EXCEEDED', 'LIMIT_PER_DAY_EXCEEDED', 'INSUFFICIENT_FUNDS'`;
const NEW_REASONS = `${OLD_REASONS}, 'FUND_CLOSED', 'FUND_NOT_AVAILABLE'`;

/**
 * ADR-17 amendment: a donation account (deferred credit) has a drive that ends.
 *
 * `accounts.funds_available_at` is the end of the drive. Before it the fund only receives: a
 * transfer FROM it is refused with FUND_NOT_AVAILABLE. From it on the fund only pays out: a transfer
 * INTO it is refused with FUND_CLOSED. NULL keeps the behaviour of before (both allowed). The rule
 * applies only while `deferred_credit` is true; switching the account back clears the time.
 *
 * Why the two never overlap: a fund that receives thousands of donations while it also pays out
 * makes every payout wait behind the donors' row locks (measured 2026-12-04: about 9 s with 40
 * donations in flight), so the drive and the spending are kept apart in time.
 *
 * The two refusals are stored like every other business rejection (`transfers.reject_reason`), so
 * the CHECK of that column takes the two new values. It is replaced with a NOT VALID constraint:
 * that takes the table lock only for a moment instead of scanning every transfer while writers wait,
 * and every existing row already passed the stricter constraint it replaces.
 *
 * `dbs_api` gets UPDATE on the new column only (the operator endpoint); `dbs_worker` needs nothing.
 * `down` refuses while a transfer holds one of the new reasons (append-only rows cannot be changed).
 */
export class AddFundAvailableAt1795000033000 implements MigrationInterface {
  name = 'AddFundAvailableAt1795000033000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      'ALTER TABLE public.accounts ADD COLUMN funds_available_at timestamptz',
    );
    await queryRunner.query(`ALTER TABLE public.transfers
      DROP CONSTRAINT transfers_reject_reason_check,
      ADD CONSTRAINT transfers_reject_reason_check CHECK (reject_reason IN (${NEW_REASONS})) NOT VALID`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT UPDATE (funds_available_at) ON public.accounts TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      `SELECT count(*)::int AS n FROM public.transfers
        WHERE reject_reason IN ('FUND_CLOSED', 'FUND_NOT_AVAILABLE')`,
    )) as { n: number }[];
    if (n > 0) {
      throw new Error(
        `Refusing to revert AddFundAvailableAt: ${n} transfers were rejected for the fund drive`,
      );
    }
    await queryRunner.query(`ALTER TABLE public.transfers
      DROP CONSTRAINT transfers_reject_reason_check,
      ADD CONSTRAINT transfers_reject_reason_check CHECK (reject_reason IN (${OLD_REASONS})) NOT VALID`);
    await queryRunner.query('ALTER TABLE public.accounts DROP COLUMN funds_available_at');
  }
}
