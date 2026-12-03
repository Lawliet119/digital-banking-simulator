import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * Graph layer, step G0: what the system side owes the graph side (docs/plans, "Lớp đồ thị").
 *
 *   - `v_graph_edges`: the one source of truth for the graph. A transfer is an edge only when all of
 *     these hold: it is a completed TRANSFER; neither end is the SYSTEM account; neither end is a
 *     donation account (an account that EVER had `account.deferred_credit.enable` audited, even if
 *     turned off since: the current flag can flip, which would make the graph of today differ from the
 *     graph built yesterday); the two accounts belong to two DIFFERENT customers.
 *   - `graph_features` and `graph_alerts`: where the graph side writes its results (features of the
 *     24 h mark, and alerts for staff). Append-only. Nothing reads them yet; nothing writes them yet.
 *
 * What the view exposes, and what it does not. Columns: `transfer_id`, `from_account`, `to_account`,
 * `amount`, `at_ms` (`created_at` cut to milliseconds, as epoch milliseconds). No customer id and no
 * name: the graph never stores identity (principle 3). The customer ids are used inside the view only,
 * to filter.
 *
 * Like `v_transfer_facts`, the view runs with its owner's rights (no security_invoker), so the worker
 * reads it with SELECT on the view alone and never on `transfers`, `accounts` or `audit_log`.
 *
 * Why `at_ms`: the time of an event is a millisecond (see transfer-facts.ts), and every comparison
 * of the graph layer uses it, with the transfer id as the tie-break for the same millisecond.
 *
 * `down` refuses while `graph_features` or `graph_alerts` hold rows: dropping them would erase what
 * was computed, and a staff-facing alert is evidence.
 */
export class AddGraphLayerStorage1795000026000 implements MigrationInterface {
  name = 'AddGraphLayerStorage1795000026000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`CREATE VIEW public.v_graph_edges AS
      SELECT t.id AS transfer_id,
             t.from_account_id AS from_account,
             t.to_account_id AS to_account,
             t.amount AS amount,
             (extract(epoch FROM date_trunc('milliseconds', t.created_at)) * 1000)::bigint AS at_ms
        FROM public.transfers t
        JOIN public.accounts a ON a.id = t.from_account_id
        JOIN public.accounts b ON b.id = t.to_account_id
       WHERE t.type = 'TRANSFER'
         AND t.status = 'COMPLETED'
         AND a.type <> 'SYSTEM' AND b.type <> 'SYSTEM'
         AND a.customer_id <> b.customer_id
         AND NOT EXISTS (
               SELECT 1 FROM public.audit_log d
                WHERE d.action = 'account.deferred_credit.enable'
                  AND d.target_type = 'account'
                  AND d.target_id IN (t.from_account_id::text, t.to_account_id::text))`);

    await queryRunner.query(`CREATE TABLE public.graph_features (
      transfer_id uuid NOT NULL,
      as_of_ms bigint NOT NULL,
      in_graph boolean NOT NULL,
      cycle_length integer NOT NULL,
      parallel_mule_count integer NOT NULL,
      dwell_time_min integer NOT NULL,
      forwarded_amount_match integer NOT NULL,
      receiver_onward_reach_7d integer NOT NULL,
      computed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT graph_features_pkey PRIMARY KEY (transfer_id, as_of_ms),
      CONSTRAINT graph_features_transfer_id_fkey FOREIGN KEY (transfer_id)
        REFERENCES public.transfers(id) ON DELETE RESTRICT,
      CONSTRAINT graph_features_as_of_check CHECK (as_of_ms >= 0),
      CONSTRAINT graph_features_cycle_length_check
        CHECK (cycle_length = 0 OR cycle_length BETWEEN 2 AND 6),
      CONSTRAINT graph_features_parallel_mule_count_check
        CHECK (parallel_mule_count = 0 OR parallel_mule_count >= 2),
      CONSTRAINT graph_features_dwell_time_check CHECK (dwell_time_min >= -1),
      CONSTRAINT graph_features_forwarded_check CHECK (forwarded_amount_match IN (0, 1)),
      CONSTRAINT graph_features_onward_reach_check CHECK (receiver_onward_reach_7d >= 0),
      CONSTRAINT graph_features_missing_check CHECK (
        in_graph OR (cycle_length = 0 AND parallel_mule_count = 0 AND dwell_time_min = -1
                     AND forwarded_amount_match = 0 AND receiver_onward_reach_7d = 0))
    )`);

    await queryRunner.query(`CREATE TABLE public.graph_alerts (
      id bigint GENERATED ALWAYS AS IDENTITY,
      pattern text NOT NULL,
      accounts uuid[] NOT NULL,
      transfer_ids uuid[] NOT NULL,
      score integer NOT NULL,
      detected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      status text NOT NULL DEFAULT 'OPEN',
      CONSTRAINT graph_alerts_pkey PRIMARY KEY (id),
      CONSTRAINT graph_alerts_pattern_check
        CHECK (pattern IN ('LAYERING_CYCLE', 'SMURF_GATHER', 'PASS_THROUGH')),
      CONSTRAINT graph_alerts_score_check CHECK (score BETWEEN 0 AND 100),
      CONSTRAINT graph_alerts_status_check CHECK (status IN ('OPEN', 'REVIEWED', 'DISMISSED')),
      CONSTRAINT graph_alerts_accounts_check
        CHECK (cardinality(accounts) >= 2 AND array_position(accounts, NULL) IS NULL),
      CONSTRAINT graph_alerts_transfer_ids_check
        CHECK (cardinality(transfer_ids) >= 1 AND array_position(transfer_ids, NULL) IS NULL)
    )`);
    await queryRunner.query(
      "CREATE INDEX graph_alerts_open_idx ON public.graph_alerts (detected_at DESC) WHERE status = 'OPEN'",
    );

    // Append-only like the other evidence tables; the status of an alert changes through a path chosen
    // at G4, not an UPDATE of these rows.
    for (const table of ['graph_features', 'graph_alerts']) {
      await queryRunner.query(`CREATE TRIGGER ${table}_append_only
        BEFORE UPDATE OR DELETE ON public.${table}
        FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
      await queryRunner.query(`CREATE TRIGGER ${table}_no_truncate
        BEFORE TRUNCATE ON public.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);
    }

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_migrator') THEN
          ALTER VIEW public.v_graph_edges OWNER TO dbs_migrator;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
          GRANT SELECT ON public.v_graph_edges TO dbs_worker;
          GRANT SELECT, INSERT ON public.graph_features TO dbs_worker;
          GRANT SELECT, INSERT ON public.graph_alerts TO dbs_worker;
          GRANT USAGE, SELECT ON SEQUENCE public.graph_alerts_id_seq TO dbs_worker;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT ON public.graph_alerts TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to drop the graph layer storage outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to drop the graph layer storage without READ COMMITTED');
    }
    // The count below sees rows committed before these locks were acquired.
    await queryRunner.query(
      'LOCK TABLE public.graph_features, public.graph_alerts IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.graph_features)
      + (SELECT count(*) FROM public.graph_alerts) AS used`)) as { used: string }[];
    if (used !== '0') {
      throw refuse(
        'Refusing to drop the graph layer storage: it holds computed features or alerts',
      );
    }
    await queryRunner.query('DROP VIEW public.v_graph_edges');
    await queryRunner.query('DROP TABLE public.graph_alerts');
    await queryRunner.query('DROP TABLE public.graph_features');
  }
}
