import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR-17 amendment: the drive of a donation account also has a start.
 *
 * `accounts.funds_open_at` and `funds_available_at` bound what the "Quỹ" pages show; neither refuses
 * a transfer into the fund any more. The end still decides from when the fund may pay out. NULL is no
 * start. The table is only locked for a moment: a nullable column without a default rewrites nothing.
 */
export class AddFundOpenAt1795000035000 implements MigrationInterface {
  name = 'AddFundOpenAt1795000035000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('ALTER TABLE public.accounts ADD COLUMN funds_open_at timestamptz');
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT UPDATE (funds_open_at) ON public.accounts TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('ALTER TABLE public.accounts DROP COLUMN funds_open_at');
  }
}
