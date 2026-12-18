import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR-27: the one-time codes mailed for transfers above the threshold. One row per mail; the newest
 * row of a (user, Idempotency-Key) is the only live code of that request. The code is stored as a
 * keyed hash, never in readable form.
 */
export class AddTransferOtps1795000057000 implements MigrationInterface {
  name = 'AddTransferOtps1795000057000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`CREATE TABLE public.transfer_otps (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL REFERENCES public.users(id),
      idem_key text NOT NULL,
      request_hash text NOT NULL,
      code_hash bytea NOT NULL CHECK (octet_length(code_hash) = 32),
      failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 100),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      expires_at timestamptz NOT NULL
    )`);
    await queryRunner.query(
      'CREATE INDEX transfer_otps_user_created_idx ON public.transfer_otps (user_id, created_at DESC)',
    );
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.transfer_otps TO dbs_api;
          GRANT UPDATE (failed_attempts, expires_at) ON public.transfer_otps TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('DROP TABLE public.transfer_otps');
  }
}
