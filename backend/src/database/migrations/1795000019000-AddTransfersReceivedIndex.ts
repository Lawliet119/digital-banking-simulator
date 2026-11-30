import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The "Quỹ" pages (ADR-17 UI) read, for a donation account, the completed transfers it received:
 * total, count, the last minute, a 30-minute histogram and the 20 latest. No index starts with
 * `to_account_id` (the two transfer indexes start with the sender), so these were scans of the
 * whole table. Partial like the others (COMPLETED transfers only) and with `amount` included, so
 * the sums are index-only.
 *
 * Plain CREATE INDEX inside the migration's transaction: it blocks writes to `transfers` while it
 * builds. Dev and demo databases are small; on a large one run it in a quiet window.
 */
export class AddTransfersReceivedIndex1795000019000 implements MigrationInterface {
  name = 'AddTransfersReceivedIndex1795000019000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`CREATE INDEX transfers_received_completed_idx
      ON public.transfers (to_account_id, created_at) INCLUDE (amount, type)
      WHERE status = 'COMPLETED'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('DROP INDEX public.transfers_received_completed_idx');
  }
}
