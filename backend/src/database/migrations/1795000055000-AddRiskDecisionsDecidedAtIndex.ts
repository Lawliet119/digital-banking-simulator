import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The due query of the delayed graph marks reads only the decisions made since what it already worked through
 * (`decided_at >= $6`). `risk_decisions` is append-only and `decided_at` follows the insert order, which is what a
 * BRIN index is for: a few pages of index, almost free on the write path, and a poll that no longer reads the history.
 *
 * Plain CREATE INDEX inside the migration's transaction: it blocks writes to `risk_decisions` while it builds (a
 * BRIN build is a single pass over the table). Dev and demo databases are small.
 */
export class AddRiskDecisionsDecidedAtIndex1795000055000 implements MigrationInterface {
  name = 'AddRiskDecisionsDecidedAtIndex1795000055000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      'CREATE INDEX risk_decisions_decided_at_brin ON public.risk_decisions USING brin (decided_at) WITH (autosummarize = on)',
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('DROP INDEX public.risk_decisions_decided_at_brin');
  }
}
