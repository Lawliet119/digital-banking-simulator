import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR-18: the transaction PIN. A customer picks six digits at sign-up and types them again to
 * confirm every transfer. It is a PIN (reused), not a one-time code.
 *
 * What this migration adds to `customers`:
 *   - `pin_hash`: HMAC-SHA-256 of the PIN, NULL for a customer who has none (a database made before
 *     this migration; such a customer cannot transfer until the database is rebuilt, there is no
 *     "set it later" flow). Never read back into any response, log, event or audit row.
 *   - `pin_failed_attempts`: consecutive wrong tries, back to 0 by a right one.
 *   - `pin_locked_until`: transfers are refused until then (DB clock).
 *
 * The api checks the PIN in its own short transaction BEFORE the transfer's one, with the customer
 * row locked, so a wrong try never leaves a REJECTED transfer behind, never spends the
 * Idempotency-Key, and a burst of parallel guesses cannot all be judged before the lock lands.
 *
 * Also: `donation_notes` becomes "the note of a transfer" for every transfer (the transfer
 * description), not only a donation: the table is unchanged, only its use widens.
 */
export class AddTransactionPin1795000022000 implements MigrationInterface {
  name = 'AddTransactionPin1795000022000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.customers
      ADD COLUMN pin_hash bytea,
      ADD COLUMN pin_failed_attempts integer NOT NULL DEFAULT 0,
      ADD COLUMN pin_locked_until timestamptz,
      ADD CONSTRAINT customers_pin_hash_size CHECK (pin_hash IS NULL OR octet_length(pin_hash) = 32),
      ADD CONSTRAINT customers_pin_failed_attempts_range CHECK (pin_failed_attempts BETWEEN 0 AND 100)`);
    await queryRunner.query(`COMMENT ON COLUMN public.customers.pin_hash IS
      'ADR-18: HMAC-SHA-256 of the six-digit transaction PIN. Never exposed.'`);

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT UPDATE (pin_failed_attempts, pin_locked_until) ON public.customers TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.customers
      DROP CONSTRAINT customers_pin_failed_attempts_range,
      DROP CONSTRAINT customers_pin_hash_size,
      DROP COLUMN pin_locked_until,
      DROP COLUMN pin_failed_attempts,
      DROP COLUMN pin_hash`);
  }
}
