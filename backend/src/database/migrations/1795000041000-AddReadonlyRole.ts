import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * BL-456 (X1 of load-scenarios-v2): dedicated read-only PostgreSQL role `dbs_readonly` for the ledger
 * invariant checker (`invariants.ts`), load-test postflight (`postflight.cjs`), flag-latency and
 * delayed-scoring / fraud-eval queries. Keeps `dbs_api` without SELECT on `pending_credits`
 * (`deferred-credit-roles.db-spec`), grants zero write privileges, and restricts PII/auth tables
 * (`customers`, `users`) to the join columns only (`id`, `user_id`, `cognito_sub`).
 */
export class AddReadonlyRole1795000041000 implements MigrationInterface {
  name = 'AddReadonlyRole1795000041000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_readonly') THEN
    CREATE ROLE dbs_readonly NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$`);
    await queryRunner.query('GRANT USAGE ON SCHEMA public TO dbs_readonly');
    await queryRunner.query(`GRANT SELECT ON
      public.accounts,
      public.transfers,
      public.ledger_entries,
      public.idempotency_keys,
      public.pending_credits,
      public.outbox_events,
      public.fraud_flags,
      public.fraud_rule_hits,
      public.risk_decisions,
      public.delayed_risk_scores,
      public.graph_alerts,
      public.graph_alert_reviews,
      public.graph_features,
      public.reconciliation_runs,
      public.notification_log,
      public.v_transfer_facts,
      public.v_graph_edges
    TO dbs_readonly`);
    await queryRunner.query('GRANT SELECT (id, user_id) ON public.customers TO dbs_readonly');
    await queryRunner.query('GRANT SELECT (id, cognito_sub) ON public.users TO dbs_readonly');
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_readonly') THEN
    REVOKE ALL ON ALL TABLES IN SCHEMA public FROM dbs_readonly;
    REVOKE USAGE ON SCHEMA public FROM dbs_readonly;
  END IF;
END $$`);
  }
}
