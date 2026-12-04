import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

const HEADER = 'LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp';

/**
 * The rule-score invariant as it was before this migration (BL-223), put back by `down`.
 */
const RULE_SCORE_HITS_BEFORE = `CREATE OR REPLACE FUNCTION public.risk_check_rule_score_hits()
  RETURNS trigger ${HEADER} AS $$
  DECLARE
    tid uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.transfer_id ELSE NEW.transfer_id END;
    expected bigint;
    total bigint;
  BEGIN
    SELECT d.rule_score,
           (SELECT COALESCE(sum(h.weight), 0) FROM public.fraud_rule_hits h WHERE h.transfer_id = f.transfer_id)
      INTO expected, total
      FROM public.fraud_flags f
      JOIN public.risk_decisions d ON d.transfer_id = f.transfer_id
     WHERE f.transfer_id = tid;
    IF FOUND AND expected <> total THEN
      RAISE EXCEPTION 'rule_score % of transfer % differs from the sum % of its rule hits', expected, tid, total
        USING ERRCODE = '23514', TABLE = TG_TABLE_NAME,
              CONSTRAINT = 'risk_decisions_rule_score_hits';
    END IF;
    RETURN NULL;
  END;
  $$`;

const FLAG_LEVEL_BEFORE = `CREATE OR REPLACE FUNCTION public.risk_check_flag_level()
  RETURNS trigger ${HEADER} AS $$
  DECLARE
    cfg jsonb;
    medium numeric;
    high numeric;
    expected text;
  BEGIN
    SELECT s.config INTO cfg FROM public.risk_rule_sets s WHERE s.version = NEW.rule_set_version;
    IF jsonb_typeof(cfg #> '{thresholds,medium}') IS DISTINCT FROM 'number'
       OR jsonb_typeof(cfg #> '{thresholds,high}') IS DISTINCT FROM 'number' THEN
      RAISE EXCEPTION 'rule set % has no numeric thresholds.medium and thresholds.high', NEW.rule_set_version
        USING ERRCODE = '23514', TABLE = 'fraud_flags',
              CONSTRAINT = 'fraud_flags_level_threshold';
    END IF;
    medium := (cfg #>> '{thresholds,medium}')::numeric;
    high := (cfg #>> '{thresholds,high}')::numeric;
    expected := CASE WHEN NEW.score >= high THEN 'HIGH'
                     WHEN NEW.score >= medium THEN 'MEDIUM'
                     ELSE 'LOW' END;
    IF NEW.risk_level IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'flag of transfer % has score % and level %, rule set % gives %',
        NEW.transfer_id, NEW.score, NEW.risk_level, NEW.rule_set_version, expected
        USING ERRCODE = '23514', TABLE = 'fraud_flags',
              CONSTRAINT = 'fraud_flags_level_threshold';
    END IF;
    RETURN NULL;
  END;
  $$`;

/** `replace` that throws when nothing matched: a silent no-op would leave a trigger judging the wrong rows. */
function rewrite(sql: string, from: string, to: string): string {
  if (!sql.includes(from)) throw new Error('Trigger text changed: cannot add the flag source');
  return sql.replace(from, to);
}

/** A flag opened by the model at t + 24h is not made of rule hits, so only a `RULES` flag is judged by them. */
const RULE_SCORE_HITS_AFTER = rewrite(
  RULE_SCORE_HITS_BEFORE,
  '     WHERE f.transfer_id = tid;',
  "     WHERE f.transfer_id = tid AND f.source = 'RULES';",
);

/** Its level is the model's call (MEDIUM), not a cut of the rule score, so the rule-set cut does not apply. */
const FLAG_LEVEL_AFTER = rewrite(
  FLAG_LEVEL_BEFORE,
  '  BEGIN\n    SELECT s.config INTO cfg',
  "  BEGIN\n    IF NEW.source <> 'RULES' THEN\n      RETURN NULL;\n    END IF;\n    SELECT s.config INTO cfg",
);

/**
 * ML M7, post-hoc flagging: `fraud_flags` learns where a flag came from.
 *
 *   - `source`: `RULES` (the six rules at t = 0, every existing row) or `DELAYED_ML_V2` (the 24-hour
 *     model with graph features, opened at t + 24h for a transfer the rules did not flag);
 *   - `ml_*`: the evidence of a `DELAYED_ML_V2` flag (model, probability, threshold, the top three
 *     features). All set for that source, all NULL for `RULES`.
 *
 * Such a flag has no rule hits and a MEDIUM level: the two cross-table invariants of BL-223 that
 * read hits and the rule-set cut now judge `RULES` flags only. The score still equals the decision's
 * rule score, so `fraud_flags_score_decision` is untouched.
 *
 * `delayed_risk_scores.flag_outcome` records what the 24-hour result led to: `SHADOW` (the version
 * only watches), `NONE` (below the threshold), `OPENED` (a new flag) or `CONFIRMED` (a flag
 * of the rules already existed, so none was added). The table stays append-only.
 *
 * `down` refuses while a model flag or an `OPENED` or `CONFIRMED` outcome exists: dropping the columns would
 * erase what the model decided.
 */
export class AddFraudFlagDelayedMlSource1795000031000 implements MigrationInterface {
  name = 'AddFraudFlagDelayedMlSource1795000031000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      ADD COLUMN source text NOT NULL DEFAULT 'RULES',
      ADD COLUMN ml_model_id text,
      ADD COLUMN ml_probability double precision,
      ADD COLUMN ml_threshold double precision,
      ADD COLUMN ml_top_features jsonb,
      ADD CONSTRAINT fraud_flags_source_check CHECK (source IN ('RULES', 'DELAYED_ML_V2')),
      ADD CONSTRAINT fraud_flags_ml_model_id_check
        CHECK (ml_model_id IS NULL OR ml_model_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
      ADD CONSTRAINT fraud_flags_ml_probability_check
        CHECK (ml_probability IS NULL OR (ml_probability >= 0 AND ml_probability <= 1)),
      ADD CONSTRAINT fraud_flags_ml_threshold_check
        CHECK (ml_threshold IS NULL OR (ml_threshold > 0 AND ml_threshold < 1)),
      ADD CONSTRAINT fraud_flags_ml_top_features_check
        CHECK (ml_top_features IS NULL
          OR (jsonb_typeof(ml_top_features) = 'array'
              AND jsonb_array_length(ml_top_features) BETWEEN 1 AND 3)),
      ADD CONSTRAINT fraud_flags_source_evidence CHECK (
        (source = 'RULES' AND ml_model_id IS NULL AND ml_probability IS NULL
          AND ml_threshold IS NULL AND ml_top_features IS NULL)
        OR
        (source = 'DELAYED_ML_V2' AND ml_model_id IS NOT NULL AND ml_probability IS NOT NULL
          AND ml_threshold IS NOT NULL AND ml_top_features IS NOT NULL
          AND risk_level = 'MEDIUM')
      )`);
    await queryRunner.query(RULE_SCORE_HITS_AFTER);
    await queryRunner.query(FLAG_LEVEL_AFTER);
    await queryRunner.query(`ALTER TABLE public.delayed_risk_scores
      ADD COLUMN flag_outcome text NOT NULL DEFAULT 'SHADOW',
      ADD CONSTRAINT delayed_risk_scores_flag_outcome_check
        CHECK (flag_outcome IN ('SHADOW', 'NONE', 'OPENED', 'CONFIRMED'))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to drop the model flag source outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to drop the model flag source without READ COMMITTED');
    }
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.delayed_risk_scores IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.fraud_flags WHERE source <> 'RULES')
      + (SELECT count(*) FROM public.delayed_risk_scores WHERE flag_outcome IN ('OPENED', 'CONFIRMED')) AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw refuse('Refusing to drop the model flag source: flags or outcomes were recorded');
    }
    await queryRunner.query(`ALTER TABLE public.delayed_risk_scores
      DROP CONSTRAINT delayed_risk_scores_flag_outcome_check,
      DROP COLUMN flag_outcome`);
    await queryRunner.query(RULE_SCORE_HITS_BEFORE);
    await queryRunner.query(FLAG_LEVEL_BEFORE);
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      DROP CONSTRAINT fraud_flags_source_evidence,
      DROP CONSTRAINT fraud_flags_ml_top_features_check,
      DROP CONSTRAINT fraud_flags_ml_threshold_check,
      DROP CONSTRAINT fraud_flags_ml_probability_check,
      DROP CONSTRAINT fraud_flags_ml_model_id_check,
      DROP CONSTRAINT fraud_flags_source_check,
      DROP COLUMN ml_top_features,
      DROP COLUMN ml_threshold,
      DROP COLUMN ml_probability,
      DROP COLUMN ml_model_id,
      DROP COLUMN source`);
  }
}
