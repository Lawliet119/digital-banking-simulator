import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

const HEADER = 'LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp';

/**
 * ML M10: ONE score. The six rules are no longer a second scorer; the model is the only one, and its
 * probability is mapped to a score from 0 to 100 (`model-score.ts`). Rule set version 7 (`mode: 'model_only'`)
 * names the model and the two thresholds that pin the map (open at 50, HIGH at 80). ADR-21 replaces ADR-20.
 *
 * Schema:
 *   - `fraud_flags.source` accepts `MODEL`: a flag the one score opened, at any of the three marks;
 *   - `fraud_flags.ml_mark_hours` (0, 24 or 168) says at which mark it opened; set for `MODEL` flags only;
 *   - `delayed_risk_scores.score`: the 0-100 score of that mark, so the API shows one number per mark and
 *     the number is evidence, not a recomputation from a rule set read later. Null for rows of versions 4-6;
 *   - `risk_decisions.rule_score` keeps its name (it is read by dashboards and tests) and under version 7 holds
 *     the score at t = 0. It is the one score of the decision, not a sum of rule weights.
 *
 * Invariants (BL-223), judged at COMMIT as before:
 *   - `fraud_flags_score_decision`: a `RULES` flag, and a `MODEL` flag opened at mark 0, have the score of the
 *     decision. A `MODEL` flag opened at 24 h or 168 h has the score OF THAT MARK (50 to 100), which is not the
 *     decision's: the decision was made at t = 0 and never changes. A flag keeps the score and level it opened with;
 *     the score of every later mark is in `delayed_risk_scores`, not in the flag;
 *   - `fraud_flags_level_threshold`: a `MODEL` flag is judged against `thresholds` {50, 80} of its rule set, like a
 *     `RULES` flag, so the level cannot disagree with the score. Only the two older delayed sources are still exempt.
 *   - `fraud_flags_source_evidence`: a `MODEL` flag carries model, probability, threshold, top features and the
 *     mark, and a score of 50 to 100. All other sources have no mark.
 *
 * `down` refuses while a `MODEL` flag, a score of a mark, or a decision or flag under version 7 exists: dropping
 * the columns would erase what the model decided.
 */
const V7_RULE_SET_CONFIG = {
  mode: 'model_only',
  thresholds: { medium: 50, high: 80 },
  rules: {
    R1: { enabled: false, weight: 0, maxTransfers: 2, windowMinutes: 10 },
    R2: { enabled: false, weight: 0, medianMultiplier: 5, historyDays: 30, minHistory: 5 },
    R3: {
      enabled: false,
      weight: 0,
      maxAccountAgeHoursExclusive: 24,
      minAmountExclusive: '10000000',
    },
    R4: { enabled: false, weight: 0, reverseWindowMinutes: 60 },
    R5: {
      enabled: false,
      weight: 0,
      minNewRecipients: 5,
      windowMinutes: 60,
      noveltyDays: 30,
      sameOwnerExempt: true,
    },
    R6: {
      enabled: false,
      weight: 0,
      minBalancePercent: 90,
      minBalance: '1000000',
      sameOwnerExempt: true,
    },
  },
  model: {
    enabled: true,
    modelId: 'lgbm-v5-20261205-s20261206',
    // The open threshold of lap 5b (ml/marks-experiment-v4.md), one value at every mark; the map gives 50 there.
    highThreshold: 0.9999798270803327,
    marks: [
      { hours: 0, threshold: 0.0031014794324192227, role: 'FLAG' },
      { hours: 24, threshold: 0.0031014794324192227, role: 'FLAG' },
      { hours: 168, threshold: 0.0031014794324192227, role: 'FLAG' },
    ],
  },
};

/** The score invariant before this migration (RULES-only, from RemoveExternalAi). */
const FLAG_SCORE_BEFORE = `CREATE OR REPLACE FUNCTION public.risk_check_flag_score()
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

const FLAG_SCORE_AFTER = `CREATE OR REPLACE FUNCTION public.risk_check_flag_score()
  RETURNS trigger ${HEADER} AS $$
  DECLARE
    expected bigint;
  BEGIN
    -- A MODEL flag opened at 24 h or 168 h has the score of that mark, not the one of the decision at t = 0.
    IF NEW.source = 'MODEL' AND NEW.ml_mark_hours <> 0 THEN
      RETURN NULL;
    END IF;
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

/** `risk_check_flag_level` as migration 31 left it: every source but RULES is exempt. */
const FLAG_LEVEL_BEFORE = `CREATE OR REPLACE FUNCTION public.risk_check_flag_level()
  RETURNS trigger ${HEADER} AS $$
  DECLARE
    cfg jsonb;
    medium numeric;
    high numeric;
    expected text;
  BEGIN
    IF NEW.source <> 'RULES' THEN
      RETURN NULL;
    END IF;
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

/** The two delayed sources of versions 4 to 6 keep their exemption; RULES and MODEL are judged by the cut. */
const FLAG_LEVEL_AFTER = FLAG_LEVEL_BEFORE.replace(
  "IF NEW.source <> 'RULES' THEN",
  "IF NEW.source IN ('DELAYED_ML_V2', 'DELAYED_ML_V3') THEN",
);

const EVIDENCE_BEFORE = `(source = 'RULES' AND ml_model_id IS NULL AND ml_probability IS NULL
          AND ml_threshold IS NULL AND ml_top_features IS NULL)
        OR
        (source IN ('DELAYED_ML_V2', 'DELAYED_ML_V3') AND ml_model_id IS NOT NULL
          AND ml_probability IS NOT NULL AND ml_threshold IS NOT NULL
          AND ml_top_features IS NOT NULL AND risk_level = 'MEDIUM')`;

const EVIDENCE_AFTER = `(source = 'RULES' AND ml_model_id IS NULL AND ml_probability IS NULL
          AND ml_threshold IS NULL AND ml_top_features IS NULL AND ml_mark_hours IS NULL)
        OR
        (source IN ('DELAYED_ML_V2', 'DELAYED_ML_V3') AND ml_model_id IS NOT NULL
          AND ml_probability IS NOT NULL AND ml_threshold IS NOT NULL
          AND ml_top_features IS NOT NULL AND risk_level = 'MEDIUM' AND ml_mark_hours IS NULL)
        OR
        (source = 'MODEL' AND ml_model_id IS NOT NULL AND ml_probability IS NOT NULL
          AND ml_threshold IS NOT NULL AND ml_top_features IS NOT NULL
          AND ml_mark_hours IN (0, 24, 168) AND score BETWEEN 50 AND 100)`;

if (!FLAG_LEVEL_AFTER.includes("'DELAYED_ML_V3'")) {
  throw new Error('Trigger text changed: cannot judge MODEL flags by the cut');
}

export class AddOneScoreModel1795000037000 implements MigrationInterface {
  name = 'AddOneScoreModel1795000037000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      ADD COLUMN ml_mark_hours smallint,
      DROP CONSTRAINT fraud_flags_source_check,
      DROP CONSTRAINT fraud_flags_source_evidence,
      ADD CONSTRAINT fraud_flags_source_check
        CHECK (source IN ('RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3', 'MODEL')),
      ADD CONSTRAINT fraud_flags_ml_mark_hours_check CHECK (ml_mark_hours IS NULL OR ml_mark_hours IN (0, 24, 168)),
      ADD CONSTRAINT fraud_flags_source_evidence CHECK (${EVIDENCE_AFTER})`);
    await queryRunner.query(`ALTER TABLE public.delayed_risk_scores
      ADD COLUMN score smallint,
      ADD CONSTRAINT delayed_risk_scores_score_check CHECK (score IS NULL OR (score >= 0 AND score <= 100))`);
    await queryRunner.query(FLAG_SCORE_AFTER);
    await queryRunner.query(FLAG_LEVEL_AFTER);
    await queryRunner.query(
      'INSERT INTO public.risk_rule_sets(version, config, created_by) VALUES (7, $1::jsonb, NULL)',
      [JSON.stringify(V7_RULE_SET_CONFIG)],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to revert the one score outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to revert the one score without READ COMMITTED');
    }
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.risk_decisions, public.delayed_risk_scores, public.risk_rule_sets IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.fraud_flags WHERE source = 'MODEL' OR rule_set_version = 7)
      + (SELECT count(*) FROM public.delayed_risk_scores WHERE score IS NOT NULL)
      + (SELECT count(*) FROM public.risk_decisions WHERE rule_set_version = 7) AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw refuse(
        'Refusing to revert the one score: decisions, flags or scores of a mark were written under it',
      );
    }
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets DISABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query('DELETE FROM public.risk_rule_sets WHERE version = 7');
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets ENABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query(FLAG_LEVEL_BEFORE);
    await queryRunner.query(FLAG_SCORE_BEFORE);
    await queryRunner.query(`ALTER TABLE public.delayed_risk_scores
      DROP CONSTRAINT delayed_risk_scores_score_check,
      DROP COLUMN score`);
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      DROP CONSTRAINT fraud_flags_source_evidence,
      DROP CONSTRAINT fraud_flags_ml_mark_hours_check,
      DROP CONSTRAINT fraud_flags_source_check,
      DROP COLUMN ml_mark_hours,
      ADD CONSTRAINT fraud_flags_source_check
        CHECK (source IN ('RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3')),
      ADD CONSTRAINT fraud_flags_source_evidence CHECK (${EVIDENCE_BEFORE})`);
  }
}
