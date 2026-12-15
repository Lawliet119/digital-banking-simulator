import type { MigrationInterface, QueryRunner } from 'typeorm';
import { createPiiCipher } from '../../common/pii/create-pii-cipher';
import type { PiiCipher } from '../../common/pii/pii-cipher';
import { DEVELOPMENT_PII_ENCRYPTION_KEY } from '../../config/validation.schema';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/** The key of this migration run. Only rows that already hold data need one. */
function migrationCipher(): PiiCipher {
  const deployed = ['staging', 'production'].includes(process.env.NODE_ENV ?? '');
  const key =
    process.env.PII_ENCRYPTION_KEY || (deployed ? undefined : DEVELOPMENT_PII_ENCRYPTION_KEY);
  if (!key) {
    throw refuse('customers holds personal data: set PII_ENCRYPTION_KEY for this migration');
  }
  return createPiiCipher({ encryptionKey: key });
}

interface ClearRow {
  id: string;
  userId: string;
  dateOfBirth: string | null;
  permanentAddress: string | null;
  phoneNumber: string | null;
}

/**
 * P4 (ADR-23): date of birth, permanent address and phone number are no longer stored in clear.
 * They are sealed together in `pii_data` with a per-row data key kept wrapped in `pii_dek`; the key
 * that wraps it is never in the database. `full_name` stays clear: staff search by name, and the ID
 * card number was already stored as an HMAC only.
 *
 * Rows that already exist are sealed here with `PII_ENCRYPTION_KEY` (always the local key: the
 * migration task has no KMS permission, and the api opens those rows with the same secret).
 * `down()` puts them back in clear with that key, and fails, changing nothing, without it.
 *
 * `customers_phone_number_check` cannot hold on ciphertext: `normalizePhoneNumber` checks the format
 * before sealing. `dbs_api` keeps its table-level SELECT and INSERT and gains no UPDATE, so a sealed
 * value cannot be rewritten by the application; `dbs_readonly` and `dbs_worker` see neither column.
 */
export class EncryptCustomerPii1795000043000 implements MigrationInterface {
  name = 'EncryptCustomerPii1795000043000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      'ALTER TABLE public.customers ADD COLUMN pii_dek bytea, ADD COLUMN pii_data bytea',
    );

    const rows = (await queryRunner.query(`SELECT id, user_id::text AS "userId",
        to_char(date_of_birth, 'YYYY-MM-DD') AS "dateOfBirth",
        permanent_address AS "permanentAddress", phone_number AS "phoneNumber"
      FROM public.customers
      WHERE date_of_birth IS NOT NULL OR permanent_address IS NOT NULL OR phone_number IS NOT NULL
      FOR UPDATE`)) as ClearRow[];
    if (rows.length > 0) {
      const cipher = migrationCipher();
      for (const { id, userId, ...pii } of rows) {
        const sealed = await cipher.seal(userId, pii);
        await queryRunner.query(
          'UPDATE public.customers SET pii_dek = $2, pii_data = $3 WHERE id = $1',
          [id, sealed.dek, sealed.data],
        );
      }
    }

    await queryRunner.query(`ALTER TABLE public.customers
      DROP CONSTRAINT customers_identity_complete,
      DROP COLUMN date_of_birth,
      DROP COLUMN permanent_address,
      DROP COLUMN phone_number,
      ADD CONSTRAINT customers_pii_shape CHECK ((pii_dek IS NULL) = (pii_data IS NULL)),
      ADD CONSTRAINT customers_identity_complete CHECK (
        verified_at IS NULL OR (
          gender IS NOT NULL AND id_issued_on IS NOT NULL AND id_number_hmac IS NOT NULL
          AND id_number_last4 IS NOT NULL AND pii_data IS NOT NULL))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.customers
      ADD COLUMN date_of_birth date,
      ADD COLUMN permanent_address text,
      ADD COLUMN phone_number text CONSTRAINT customers_phone_number_check CHECK (phone_number ~ '^\\+84[35789][0-9]{8}$')`);

    const rows = (await queryRunner.query(`SELECT id, user_id::text AS "userId", pii_dek AS dek,
        pii_data AS data FROM public.customers WHERE pii_data IS NOT NULL FOR UPDATE`)) as {
      id: string;
      userId: string;
      dek: Buffer;
      data: Buffer;
    }[];
    if (rows.length > 0) {
      const cipher = migrationCipher();
      for (const row of rows) {
        const pii = await cipher.open<Omit<ClearRow, 'id' | 'userId'>>(row.userId, row);
        await queryRunner.query(
          `UPDATE public.customers SET date_of_birth = $2, permanent_address = $3, phone_number = $4
           WHERE id = $1`,
          [row.id, pii.dateOfBirth, pii.permanentAddress, pii.phoneNumber],
        );
      }
    }

    await queryRunner.query(`ALTER TABLE public.customers
      DROP CONSTRAINT customers_identity_complete,
      DROP CONSTRAINT customers_pii_shape,
      DROP COLUMN pii_dek,
      DROP COLUMN pii_data,
      ADD CONSTRAINT customers_identity_complete CHECK (
        verified_at IS NULL OR (
          date_of_birth IS NOT NULL AND gender IS NOT NULL AND permanent_address IS NOT NULL
          AND id_issued_on IS NOT NULL AND id_number_hmac IS NOT NULL AND id_number_last4 IS NOT NULL
          AND phone_number IS NOT NULL))`);
  }
}
