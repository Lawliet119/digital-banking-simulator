import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sign-up reads the customer from the QR of their ID card (CCCD) instead of a typed name.
 *
 * The full ID number is never stored: `id_number_hmac` (HMAC-SHA-256 with ID_CARD_HMAC_KEY) is unique,
 * so one card opens one customer, and `id_number_last4` is what screens show. A plain hash would not
 * do: 12 digits with a known structure are a small space to brute-force. `phone_number` is E.164 as
 * given at sign-up, not verified. Every column is nullable: rows created before this release keep
 * NULL (and show as not verified); new rows always fill them (`customers_identity_complete`).
 *
 * The api already has table-level SELECT, INSERT on customers, which covers the new columns; it
 * gains no UPDATE on any of them.
 */
export class AddCustomerIdentity1795000016000 implements MigrationInterface {
  name = 'AddCustomerIdentity1795000016000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.customers
      ADD COLUMN date_of_birth date,
      ADD COLUMN gender text CONSTRAINT customers_gender_check CHECK (gender IN ('MALE', 'FEMALE')),
      ADD COLUMN permanent_address text,
      ADD COLUMN id_issued_on date,
      ADD COLUMN id_number_hmac bytea,
      ADD COLUMN id_number_last4 text CONSTRAINT customers_id_number_last4_check CHECK (id_number_last4 ~ '^[0-9]{4}$'),
      ADD COLUMN phone_number text CONSTRAINT customers_phone_number_check CHECK (phone_number ~ '^\\+84[35789][0-9]{8}$'),
      ADD COLUMN verified_at timestamptz,
      ADD CONSTRAINT customers_identity_complete CHECK (
        verified_at IS NULL OR (
          date_of_birth IS NOT NULL AND gender IS NOT NULL AND permanent_address IS NOT NULL
          AND id_issued_on IS NOT NULL AND id_number_hmac IS NOT NULL AND id_number_last4 IS NOT NULL
          AND phone_number IS NOT NULL))`);
    await queryRunner.query(`CREATE UNIQUE INDEX customers_id_number_hmac_key
      ON public.customers (id_number_hmac) WHERE id_number_hmac IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('DROP INDEX public.customers_id_number_hmac_key');
    await queryRunner.query(`ALTER TABLE public.customers
      DROP CONSTRAINT customers_identity_complete,
      DROP COLUMN verified_at,
      DROP COLUMN phone_number,
      DROP COLUMN id_number_last4,
      DROP COLUMN id_number_hmac,
      DROP COLUMN id_issued_on,
      DROP COLUMN permanent_address,
      DROP COLUMN gender,
      DROP COLUMN date_of_birth`);
  }
}
