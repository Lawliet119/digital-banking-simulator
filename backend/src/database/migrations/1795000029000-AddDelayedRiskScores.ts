import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * Graph layer G5 (ML M7): append-only storage for delayed 24-hour shadow ML scores.
 *
 * `risk_decisions` has one immutable row per transfer (at t = 0) and `fraud_flags` enforces the
 * rule-score invariant trigger. Storing the delayed 24-hour shadow result (using 15 historical
 * features + 5 graph features at `as_of = t + 24h`) in its own append-only table keeps
 * `risk_decisions` and `fraud_flags` untouched and lets multiple models be evaluated at the same
 * mark without mutating prior evidence.
 *
 * `down` refuses while rows exist so recorded shadow evaluations are never dropped silently.
 */
export class AddDelayedRiskScores1795000029000 implements MigrationInterface {
  name = 'AddDelayedRiskScores1795000029000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`CREATE TABLE public.delayed_risk_scores (
      transfer_id uuid NOT NULL,
      as_of_ms bigint NOT NULL,
      model_id text NOT NULL,
      probability double precision NOT NULL,
      threshold double precision NOT NULL,
      would_flag boolean NOT NULL,
      top_features jsonb NOT NULL,
      scored_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT delayed_risk_scores_pkey PRIMARY KEY (transfer_id, as_of_ms, model_id),
      CONSTRAINT delayed_risk_scores_transfer_id_fkey FOREIGN KEY (transfer_id)
        REFERENCES public.transfers(id) ON DELETE RESTRICT,
      CONSTRAINT delayed_risk_scores_as_of_check CHECK (as_of_ms >= 0),
      CONSTRAINT delayed_risk_scores_probability_check
        CHECK (probability >= 0 AND probability <= 1),
      CONSTRAINT delayed_risk_scores_threshold_check
        CHECK (threshold > 0 AND threshold < 1),
      CONSTRAINT delayed_risk_scores_top_features_check
        CHECK (jsonb_typeof(top_features) = 'array')
    )`);

    await queryRunner.query(
      'CREATE INDEX delayed_risk_scores_scored_at_idx ON public.delayed_risk_scores (scored_at DESC)',
    );

    await queryRunner.query(`CREATE TRIGGER delayed_risk_scores_append_only
      BEFORE UPDATE OR DELETE ON public.delayed_risk_scores
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);

    await queryRunner.query(`CREATE TRIGGER delayed_risk_scores_no_truncate
      BEFORE TRUNCATE ON public.delayed_risk_scores
      FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
          GRANT SELECT, INSERT ON public.delayed_risk_scores TO dbs_worker;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT ON public.delayed_risk_scores TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to drop delayed_risk_scores outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to drop delayed_risk_scores without READ COMMITTED');
    }
    await queryRunner.query('LOCK TABLE public.delayed_risk_scores IN ACCESS EXCLUSIVE MODE');
    const [{ used }] = (await queryRunner.query(
      'SELECT count(*) AS used FROM public.delayed_risk_scores',
    )) as { used: string }[];
    if (used !== '0') {
      throw refuse('Refusing to drop delayed_risk_scores: it holds recorded evaluations');
    }
    await queryRunner.query('DROP TABLE public.delayed_risk_scores');
  }
}
