import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * `v_graph_edges` (migration 1795000026000) excludes every account that ever had
 * `account.deferred_credit.enable` audited, via a `NOT EXISTS` lookup on `public.audit_log`
 * matching `(action, target_type, target_id)`. `audit_log` had no index on `target_id`.
 *
 * A partial index restricted to `action = 'account.deferred_credit.enable' AND target_type = 'account'`
 * keeps write overhead near zero for normal audit entries (only donation-fund activations enter the
 * index) while letting the planner satisfy the view's `NOT EXISTS` via an index scan on `target_id`.
 *
 * Plain CREATE INDEX inside the migration's transaction: it blocks writes to `audit_log` while it
 * builds. Dev and demo databases are small; on a large one run it in a quiet window.
 */
export class AddAuditLogDeferredCreditIndex1795000027000 implements MigrationInterface {
  name = 'AddAuditLogDeferredCreditIndex1795000027000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`CREATE INDEX audit_log_deferred_credit_enable_target_idx
      ON public.audit_log (target_id)
      WHERE action = 'account.deferred_credit.enable' AND target_type = 'account'`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query('DROP INDEX public.audit_log_deferred_credit_enable_target_idx');
  }
}
