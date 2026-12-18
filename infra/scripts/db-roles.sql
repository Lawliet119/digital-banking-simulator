-- Postgres roles and grants of the application (database-design §8). Idempotent: run it as the
-- database owner (dbs_migrator, or the master user on RDS) AFTER every `migration:run`, because a
-- new table has no grants until it is listed here.
--
--   dbs_migrator the migration execution runner (DDL owner)
--   dbs_api      the ECS service `api`
--   dbs_worker   the ECS service `worker` (relay, consumers, cleanup)
--   dbs_readonly read-only role for invariant checker, load postflight and reporting (BL-456)
--
-- On RDS the user that runs this file or `migration:run` is the master user, which is not a real
-- superuser. `ALTER VIEW ... OWNER TO dbs_migrator` below (and in migration 1793664000000) needs
-- the right to SET ROLE to dbs_migrator, so before the FIRST migration of a database the master
-- must hold it: create the role if missing, then `GRANT dbs_migrator TO <master>;` (BL-195,
-- infra/terraform/README.md "Role chạy migration"). Neither this file nor the migration grants it
-- to the user that runs them.
--
-- The roles are created NOLOGIN. Their login and password come from Secrets Manager (BL-103):
-- infra/scripts/db-roles.sh runs the ECS task `dbs-db-roles` (backend/src/scripts/provision-db-roles.ts)
-- as the master user, BEFORE the first migration, and it also gives dbs_migrator CREATE on schema public
-- and on the database. From then on dbs_migrator runs every migration and owns every table, so this
-- file runs as dbs_migrator, not as the master. The application must never connect as the owner of the
-- tables.
--
-- Nobody gets UPDATE or DELETE on ledger_entries, transfers or audit_log; the append-only triggers
-- of DBS-27 are the second line behind these grants. `SELECT ... FOR UPDATE` needs UPDATE on at
-- least one column of the table, which is why accounts has a column-level UPDATE.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_migrator') THEN
    CREATE ROLE dbs_migrator NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
    CREATE ROLE dbs_api NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
    CREATE ROLE dbs_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_readonly') THEN
    CREATE ROLE dbs_readonly NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

-- dbs_migrator grants & default privileges
GRANT USAGE, CREATE ON SCHEMA public TO dbs_migrator;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO dbs_migrator;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public TO dbs_migrator;
GRANT ALL PRIVILEGES ON ALL ROUTINES IN SCHEMA public TO dbs_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO dbs_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO dbs_migrator;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON ROUTINES TO dbs_migrator;

-- Transfer view ownership of v_transfer_facts to dbs_migrator (BL-005)
-- The view runs with its owner's rights (no security_invoker on purpose), so dbs_worker
-- can query the contract columns without requiring SELECT privilege on transfers.
ALTER VIEW public.v_transfer_facts OWNER TO dbs_migrator;

-- Start from nothing so that a grant removed from this file is removed from the database too.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM dbs_api, dbs_worker, dbs_readonly;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM dbs_api, dbs_worker, dbs_readonly;
REVOKE ALL ON ALL ROUTINES IN SCHEMA public FROM dbs_api, dbs_worker, dbs_readonly;
GRANT USAGE ON SCHEMA public TO dbs_api, dbs_worker, dbs_readonly;

-- dbs_api
GRANT SELECT, INSERT ON users TO dbs_api;
GRANT UPDATE (sessions_revoked_at) ON users TO dbs_api;
GRANT SELECT, INSERT ON customers TO dbs_api;
-- POST /v1/accounts locks the customer row (SELECT ... FOR UPDATE, BR-14), and PostgreSQL asks for the
-- UPDATE privilege on at least one column for any row lock. full_name is the one column that may
-- legitimately change later; user_id and created_at stay unchangeable.
GRANT UPDATE (full_name) ON customers TO dbs_api;
GRANT SELECT, INSERT ON accounts TO dbs_api;
GRANT UPDATE (balance, status, updated_at) ON accounts TO dbs_api;
GRANT SELECT, INSERT ON transfers TO dbs_api;
GRANT SELECT, INSERT ON ledger_entries TO dbs_api;
GRANT SELECT, INSERT ON idempotency_keys TO dbs_api;
GRANT UPDATE (transfer_id, response_code, response_body) ON idempotency_keys TO dbs_api;
-- ADR-27: mailed codes of large transfers; only the try counter and the expiry ever change.
DO $$
BEGIN
  IF to_regclass('public.transfer_otps') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.transfer_otps TO dbs_api;
    GRANT UPDATE (failed_attempts, expires_at) ON public.transfer_otps TO dbs_api;
  END IF;
END $$;
GRANT INSERT ON outbox_events TO dbs_api;
GRANT SELECT, INSERT ON audit_log TO dbs_api;
GRANT SELECT ON fraud_flags TO dbs_api;
GRANT UPDATE (review_status, reviewed_by, reviewed_at, review_note) ON fraud_flags TO dbs_api;
GRANT SELECT ON fraud_rule_hits TO dbs_api;
GRANT SELECT ON v_transfer_facts TO dbs_api;
GRANT SELECT, INSERT ON risk_rule_sets TO dbs_api;
GRANT SELECT ON reconciliation_runs TO dbs_api;
-- GET /v1/notifications reads the caller's notices; only the worker writes them.
GRANT SELECT ON notification_log TO dbs_api;
-- Marking a notice read is the one write of the api; the column exists from migration 1795000015000.
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'notification_log'
                AND column_name = 'read_at') THEN
    GRANT UPDATE (read_at) ON public.notification_log TO dbs_api;
  END IF;
END $$;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dbs_api;

-- dbs_worker
GRANT SELECT ON accounts TO dbs_worker;
GRANT SELECT ON v_transfer_facts TO dbs_worker;
GRANT SELECT ON ledger_entries TO dbs_worker;
GRANT SELECT, DELETE ON idempotency_keys TO dbs_worker;
-- DELETE here covers every row, but the trigger outbox_events_no_delete_unpublished (BL-180,
-- migration 1795000004000) refuses to delete a row with published_at IS NULL, so only the cleanup
-- of published rows can succeed.
GRANT SELECT, DELETE ON outbox_events TO dbs_worker;
GRANT UPDATE (published_at) ON outbox_events TO dbs_worker;
-- BL-181 (migration 1795000009000): the relay counts a failure that will repeat and quarantines the
-- event. Column level, like published_at: dbs_worker cannot touch event_type, payload or the ids.
-- Guarded like risk_decisions below: this file also runs on a database migrated only up to step 7.
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns
              WHERE table_schema = 'public' AND table_name = 'outbox_events'
                AND column_name = 'quarantined_at') THEN
    GRANT UPDATE (attempts, last_attempt_at, last_error_code, quarantined_at)
      ON public.outbox_events TO dbs_worker;
  END IF;
END $$;
GRANT SELECT, INSERT, DELETE ON processed_events TO dbs_worker;
GRANT INSERT ON audit_log TO dbs_worker;
GRANT SELECT, INSERT ON fraud_flags TO dbs_worker;
GRANT SELECT, INSERT ON fraud_rule_hits TO dbs_worker;
GRANT SELECT ON risk_rule_sets TO dbs_worker;
GRANT SELECT, INSERT, DELETE ON notification_log TO dbs_worker;
GRANT SELECT, INSERT, DELETE ON reconciliation_runs TO dbs_worker;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO dbs_worker;

-- RSK-01: risk_decisions exists only from migration 1793836800000 on. The guard lets this file run
-- on a database migrated only up to step 7 (TC-119-01) as well as on a full one.
DO $$
BEGIN
  IF to_regclass('public.risk_decisions') IS NOT NULL THEN
    GRANT SELECT ON public.risk_decisions TO dbs_api;
    GRANT SELECT, INSERT ON public.risk_decisions TO dbs_worker;
  END IF;
END $$;

-- ADR-17 (migration 1795000018000): deferred credit of donation accounts. The api inserts the
-- pending row and flips the account flag (operator toggle); the worker lists unsettled rows and runs
-- the SECURITY DEFINER settlement function, without INSERT on ledger_entries or UPDATE on accounts.
DO $$
BEGIN
  IF to_regclass('public.pending_credits') IS NOT NULL THEN
    GRANT INSERT ON public.pending_credits TO dbs_api;
    GRANT UPDATE (deferred_credit) ON public.accounts TO dbs_api;
    GRANT SELECT ON public.pending_credits TO dbs_worker;
    GRANT EXECUTE ON FUNCTION public.settle_pending_credits(uuid, integer) TO dbs_worker;
  END IF;
END $$;

-- ADR-17 (migration 1795000020000): the donor's message and name choice. The api writes it with the
-- donation and reads it for the fund page; nothing updates or deletes it.
DO $$
BEGIN
  IF to_regclass('public.donation_notes') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.donation_notes TO dbs_api;
  END IF;
END $$;

-- BL-452 (migration 1795000021000): the donation summary addresses the fund owner through
-- customers (id, user_id); the worker sees no other customer column.
DO $$
BEGIN
  IF to_regclass('public.pending_credits_settled_idx') IS NOT NULL THEN
    GRANT SELECT (id, user_id) ON public.customers TO dbs_worker;
  END IF;
END $$;

-- Graph layer G0 (migration 1795000026000): the worker reads the graph view (never transfers, accounts
-- or audit_log: the view runs with its owner's rights) and writes the computed features and alerts, which
-- nothing may change afterwards; the api only reads the alerts for the staff screen.
DO $$
BEGIN
  IF to_regclass('public.v_graph_edges') IS NOT NULL THEN
    ALTER VIEW public.v_graph_edges OWNER TO dbs_migrator;
    GRANT SELECT ON public.v_graph_edges TO dbs_worker;
    GRANT SELECT, INSERT ON public.graph_features TO dbs_worker;
    GRANT SELECT, INSERT ON public.graph_alerts TO dbs_worker;
    GRANT USAGE, SELECT ON SEQUENCE public.graph_alerts_id_seq TO dbs_worker;
    GRANT SELECT ON public.graph_alerts TO dbs_api;
  END IF;
  IF to_regclass('public.graph_alert_reviews') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.graph_alert_reviews TO dbs_api;
    GRANT USAGE, SELECT ON SEQUENCE public.graph_alert_reviews_id_seq TO dbs_api;
    GRANT SELECT ON public.graph_alert_reviews TO dbs_worker;
  END IF;
  IF to_regclass('public.delayed_risk_scores') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.delayed_risk_scores TO dbs_worker;
    GRANT SELECT ON public.delayed_risk_scores TO dbs_api;
  END IF;
END $$;

-- ML M10 followups: columns the api writes with an existing column grant of the same table.
-- BL-467 (migration 1795000038000): how a flag was closed, written with the review columns.
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public'
             AND table_name = 'fraud_flags' AND column_name = 'closed_by_action') THEN
    GRANT UPDATE (closed_by_action) ON public.fraud_flags TO dbs_api;
  END IF;
END $$;
-- BL-472 (migration 1795000039000): the reason code of the current lock, written with accounts.status.
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public'
             AND table_name = 'accounts' AND column_name = 'lock_reason') THEN
    GRANT UPDATE (lock_reason) ON public.accounts TO dbs_api;
  END IF;
END $$;

-- ADR-25 (migration 1795000050000): the workflow engine, as dbs_api. The REVOKE ALL above took these away.
DO $$
BEGIN
  IF to_regclass('public.workflow_definitions') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.workflow_definitions, public.workflow_versions,
      public.workflow_instances, public.workflow_tasks, public.workflow_steps,
      public.staff_directory TO dbs_api;
    GRANT UPDATE (graph, status, published_at) ON public.workflow_versions TO dbs_api;
    GRANT UPDATE (status, context, current_node, error_code, finished_at) ON public.workflow_instances TO dbs_api;
    GRANT UPDATE (status, decision, note, decided_at) ON public.workflow_tasks TO dbs_api;
    GRANT USAGE ON SEQUENCE public.workflow_steps_id_seq TO dbs_api;
    -- Not the typed values (input, context) nor the free-text note.
    GRANT SELECT ON public.workflow_definitions, public.workflow_versions, public.workflow_steps TO dbs_readonly;
    GRANT SELECT (id, version_id, started_by, status, current_node, idempotency_key, error_code, created_at, finished_at)
      ON public.workflow_instances TO dbs_readonly;
    GRANT SELECT (id, instance_id, node_id, assignee_id, status, decision, created_at, decided_at)
      ON public.workflow_tasks TO dbs_readonly;
  END IF;
END $$;
-- ADR-25 (migration 1795000053000): sealed values of a run (citizen ids). Insert-only; nothing for dbs_readonly.
DO $$
BEGIN
  IF to_regclass('public.workflow_instance_secrets') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.workflow_instance_secrets TO dbs_api;
  END IF;
END $$;
-- ADR-25 (migration 1795000058000): the values filled at a step. Insert-only; nothing for dbs_readonly.
DO $$
BEGIN
  IF to_regclass('public.workflow_task_inputs') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.workflow_task_inputs TO dbs_api;
  END IF;
END $$;
-- ADR-25 (migration 1795000054000): attachments of runs. The only update is binding a file to its run.
DO $$
BEGIN
  IF to_regclass('public.workflow_files') IS NOT NULL THEN
    GRANT SELECT, INSERT ON public.workflow_files TO dbs_api;
    GRANT UPDATE (instance_id, field_key) ON public.workflow_files TO dbs_api;
  END IF;
END $$;
-- ADR-26 (migration 1795000051000): the run that holds a review lock, written with accounts.status.
DO $$
BEGIN
  IF EXISTS (SELECT FROM information_schema.columns WHERE table_schema = 'public'
             AND table_name = 'accounts' AND column_name = 'review_instance_id') THEN
    GRANT UPDATE (review_instance_id) ON public.accounts TO dbs_api;
  END IF;
END $$;

-- RSK-02: gate functions only; no gate-table privileges and no API execution.
DO $$
BEGIN
  IF to_regprocedure('public.ai_gate_acquire(uuid,text,integer,integer)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.ai_gate_acquire(uuid,text,integer,integer) TO dbs_worker;
  END IF;
  IF to_regprocedure('public.ai_gate_release(uuid)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.ai_gate_release(uuid) TO dbs_worker;
  END IF;
END $$;

-- BL-456 (migration 1795000041000): dbs_readonly for invariant checker, postflight and load-test evaluation.
-- Pure SELECT; customers and users are column-scoped to join identifiers only (no PII or PIN hash).
GRANT SELECT ON accounts, transfers, ledger_entries, idempotency_keys, outbox_events,
  fraud_flags, fraud_rule_hits, reconciliation_runs, notification_log, v_transfer_facts TO dbs_readonly;
GRANT SELECT (id, user_id) ON customers TO dbs_readonly;
GRANT SELECT (id, cognito_sub) ON users TO dbs_readonly;
DO $$
BEGIN
  IF to_regclass('public.risk_decisions') IS NOT NULL THEN
    GRANT SELECT ON public.risk_decisions TO dbs_readonly;
  END IF;
  IF to_regclass('public.pending_credits') IS NOT NULL THEN
    GRANT SELECT ON public.pending_credits TO dbs_readonly;
  END IF;
  IF to_regclass('public.v_graph_edges') IS NOT NULL THEN
    GRANT SELECT ON public.v_graph_edges TO dbs_readonly;
  END IF;
  IF to_regclass('public.graph_features') IS NOT NULL THEN
    GRANT SELECT ON public.graph_features TO dbs_readonly;
  END IF;
  IF to_regclass('public.graph_alerts') IS NOT NULL THEN
    GRANT SELECT ON public.graph_alerts TO dbs_readonly;
  END IF;
  IF to_regclass('public.graph_alert_reviews') IS NOT NULL THEN
    GRANT SELECT ON public.graph_alert_reviews TO dbs_readonly;
  END IF;
  IF to_regclass('public.delayed_risk_scores') IS NOT NULL THEN
    GRANT SELECT ON public.delayed_risk_scores TO dbs_readonly;
  END IF;
END $$;
