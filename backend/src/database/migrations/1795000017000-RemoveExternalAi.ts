import type { MigrationInterface, QueryRunner } from 'typeorm';
import { AiGatePermitExpiry1795000003000 } from './1795000003000-AiGatePermitExpiry';
import { CreateAiGate1795000001000 } from './1795000001000-CreateAiGate';

const HEADER = 'LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp';

/** The flag's score equals the decision's rule score: there is nothing else to add. */
const FLAG_SCORE_RULES_ONLY = `CREATE OR REPLACE FUNCTION public.risk_check_flag_score()
  RETURNS trigger ${HEADER} AS $$
  DECLARE
    expected bigint;
  BEGIN
    SELECT d.rule_score::bigint INTO expected
      FROM public.risk_decisions d WHERE d.transfer_id = NEW.transfer_id;
    IF FOUND AND NEW.score <> expected THEN
      RAISE EXCEPTION 'flag score % of transfer % differs from rule_score = %',
        NEW.score, NEW.transfer_id, expected
        USING ERRCODE = '23514', TABLE = 'fraud_flags',
              CONSTRAINT = 'fraud_flags_score_decision';
    END IF;
    RETURN NULL;
  END;
  $$`;

const FLAG_SCORE_WITH_AI = `CREATE OR REPLACE FUNCTION public.risk_check_flag_score()
  RETURNS trigger ${HEADER} AS $$
  DECLARE
    expected bigint;
  BEGIN
    SELECT d.rule_score::bigint + d.ai_applied_weight::bigint INTO expected
      FROM public.risk_decisions d WHERE d.transfer_id = NEW.transfer_id;
    IF FOUND AND NEW.score <> expected THEN
      RAISE EXCEPTION 'flag score % of transfer % differs from rule_score + ai_applied_weight = %',
        NEW.score, NEW.transfer_id, expected
        USING ERRCODE = '23514', TABLE = 'fraud_flags',
              CONSTRAINT = 'fraud_flags_score_decision';
    END IF;
    RETURN NULL;
  END;
  $$`;

/**
 * Fraud scoring is the six rules R1 to R6 only: no outside AI service is called any more (the
 * place is kept for a model trained in house, which needs no gate or provider fields).
 *
 *   - the AI admission gate goes: `ai_gate_acquire`, `ai_gate_release` and the three `ai_gate_*` tables;
 *   - `risk_decisions` loses `mode` and every AI column (status, applied weight, probability,
 *     provider, models, hashes, request id) with the CHECKs that tied them together. `rule_score`
 *     and `feature_snapshot` stay: the facts the rules saw are what a model would be trained on;
 *   - the flag-score invariant becomes `fraud_flags.score = risk_decisions.rule_score`.
 *
 * `risk_decisions` is append-only; dropping columns is a schema change, not an UPDATE, so its
 * trigger does not fire. Existing decisions keep their rule score and snapshot.
 *
 * `down` puts the columns back as they were (rows get `rule_only` / `DISABLED` / 0, the values every
 * rules-only decision had) and recreates the gate through the migrations that made it.
 */
export class RemoveExternalAi1795000017000 implements MigrationInterface {
  name = 'RemoveExternalAi1795000017000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`DROP FUNCTION public.ai_gate_acquire(uuid, text, integer, integer);
      DROP FUNCTION public.ai_gate_release(uuid);
      DROP TABLE public.ai_gate_permits, public.ai_gate_days, public.ai_gate_policy;`);
    await queryRunner.query(FLAG_SCORE_RULES_ONLY);
    // Dropping a column also drops every CHECK that names it (mode_metadata, status_probability, ...).
    await queryRunner.query(`ALTER TABLE public.risk_decisions
      DROP COLUMN mode,
      DROP COLUMN ai_status,
      DROP COLUMN ai_applied_weight,
      DROP COLUMN probability,
      DROP COLUMN provider,
      DROP COLUMN requested_model,
      DROP COLUMN response_model,
      DROP COLUMN rubric_sha256,
      DROP COLUMN input_sha256,
      DROP COLUMN provider_request_id`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.risk_decisions
      ADD COLUMN mode text NOT NULL DEFAULT 'rule_only',
      ADD COLUMN ai_status text NOT NULL DEFAULT 'DISABLED',
      ADD COLUMN ai_applied_weight int NOT NULL DEFAULT 0,
      ADD COLUMN probability double precision,
      ADD COLUMN provider text,
      ADD COLUMN requested_model text,
      ADD COLUMN response_model text,
      ADD COLUMN rubric_sha256 text,
      ADD COLUMN input_sha256 text,
      ADD COLUMN provider_request_id text`);
    await queryRunner.query(`ALTER TABLE public.risk_decisions
      ALTER COLUMN mode DROP DEFAULT,
      ALTER COLUMN ai_status DROP DEFAULT,
      ALTER COLUMN ai_applied_weight DROP DEFAULT,
      ADD CONSTRAINT risk_decisions_mode_check CHECK (mode IN ('rule_only','rules_with_external_ai')),
      ADD CONSTRAINT risk_decisions_ai_status_check CHECK (ai_status IN
        ('DISABLED','SUCCEEDED','UNAVAILABLE','REFUSED','INVALID_RESPONSE','BUDGET_EXHAUSTED','CONFIG_INVALID')),
      ADD CONSTRAINT risk_decisions_ai_applied_weight_check CHECK (ai_applied_weight >= 0),
      ADD CONSTRAINT risk_decisions_rubric_sha256_check CHECK (rubric_sha256 ~ '^[0-9a-f]{64}$'),
      ADD CONSTRAINT risk_decisions_input_sha256_check CHECK (input_sha256 ~ '^[0-9a-f]{64}$'),
      ADD CONSTRAINT risk_decisions_total_fits_int
        CHECK (rule_score::bigint + ai_applied_weight::bigint <= 2147483647),
      ADD CONSTRAINT risk_decisions_mode_metadata CHECK (
        (mode = 'rule_only' AND ai_status = 'DISABLED'
          AND probability IS NULL AND ai_applied_weight = 0
          AND provider IS NULL AND requested_model IS NULL AND response_model IS NULL
          AND rubric_sha256 IS NULL AND input_sha256 IS NULL AND provider_request_id IS NULL)
        OR
        (mode = 'rules_with_external_ai' AND ai_status NOT IN ('DISABLED','CONFIG_INVALID')
          AND provider IS NOT NULL AND requested_model IS NOT NULL
          AND rubric_sha256 IS NOT NULL AND input_sha256 IS NOT NULL)
        OR
        (mode = 'rules_with_external_ai' AND ai_status = 'CONFIG_INVALID'
          AND probability IS NULL AND ai_applied_weight = 0
          AND response_model IS NULL AND provider_request_id IS NULL)
      ),
      ADD CONSTRAINT risk_decisions_status_probability CHECK (
        (ai_status = 'SUCCEEDED' AND probability IS NOT NULL
          AND probability >= 0 AND probability <= 1)
        OR
        (ai_status <> 'SUCCEEDED' AND probability IS NULL AND ai_applied_weight = 0)
      )`);
    await queryRunner.query(FLAG_SCORE_WITH_AI);
    await new CreateAiGate1795000001000().up(queryRunner);
    await new AiGatePermitExpiry1795000003000().up(queryRunner);
  }
}
