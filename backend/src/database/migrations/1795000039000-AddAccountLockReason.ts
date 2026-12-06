import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `accounts.lock_reason` (report đánh giá ML M10 P7, BL-472): the reason code of the current lock.
 * The operator picks one of five codes; `SuspendedCustomerGuard` blocks the customer's whole app only for the
 * investigation codes (`CONFIRMED_FRAUD`, `SUSPICIOUS_ACTIVITY`, `COMPLIANCE_HOLD`). An ACTIVE account has no
 * value. A LOCKED row from before this migration keeps NULL and the guard treats it as blocking, the behaviour
 * it had when locked: nothing is backfilled.
 *
 * Never leaves the operator side: not in the outbox event, not in any customer response (BR-13). `dbs_api`
 * writes it with `status`, as a column grant like it (1793664000000).
 */
export class AddAccountLockReason1795000039000 implements MigrationInterface {
  name = 'AddAccountLockReason1795000039000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.accounts
      ADD COLUMN lock_reason text,
      ADD CONSTRAINT accounts_lock_reason_check CHECK (lock_reason IN
        ('CONFIRMED_FRAUD', 'SUSPICIOUS_ACTIVITY', 'CUSTOMER_REQUEST', 'COMPLIANCE_HOLD', 'OPERATOR_LOCK')),
      ADD CONSTRAINT accounts_lock_reason_locked_check CHECK (status = 'LOCKED' OR lock_reason IS NULL)`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT UPDATE (lock_reason) ON public.accounts TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.accounts
      DROP CONSTRAINT accounts_lock_reason_locked_check,
      DROP CONSTRAINT accounts_lock_reason_check,
      DROP COLUMN lock_reason`);
  }
}
