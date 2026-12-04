import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * ML M9: one model, three marks (t = 0, 24 h, 168 h), rule set version 6.
 *
 * Rules, weights and thresholds are those of version 5. The two model blocks of version 5 (`ml`, the
 * v1 shadow at t = 0, and `delayedMl`, the v2 flagger at 24 h) are replaced by ONE `model` block:
 * `lgbm-v3-20261204` with a threshold and a role per mark. The thresholds are the ones frozen on the
 * train part before the holdout `dbs-ml-v4` ran (ml/marks-experiment.md):
 *
 *   - t = 0, 0.0016464291365832246, ADVISORY: on the holdout it flags 20.23 per 1,000 against a
 *     ceiling of 20, so it may not open flags; the rules decide, the model is shown next to them;
 *   - 24 h, 0.014607583145735136, FLAG;
 *   - 168 h, 0.014607583145735136, FLAG.
 *
 * Schema:
 *   - `fraud_flags.source` accepts `DELAYED_ML_V3`, with the same evidence columns as `DELAYED_ML_V2`.
 *     The two cross-table invariants of BL-223 already judge `RULES` flags only (migration 31), so
 *     they need no change, and `fraud_flags_score_decision` (score = rule_score) is untouched;
 *   - `delayed_risk_scores.mark_hours` (24 or 168) says which mark a result belongs to. Every row
 *     written before this migration is a 24 h result, hence the default. The table stays append-only.
 *
 * `down` refuses while any `DELAYED_ML_V3` flag, 168 h result, or decision or flag under version 6 exists.
 */
const V6_RULE_SET_CONFIG = {
  mode: 'rule_only',
  thresholds: { medium: 40, high: 70 },
  rules: {
    R1: { enabled: true, weight: 40, maxTransfers: 2, windowMinutes: 10 },
    R2: { enabled: true, weight: 5, medianMultiplier: 5, historyDays: 30, minHistory: 5 },
    R3: {
      enabled: true,
      weight: 35,
      maxAccountAgeHoursExclusive: 24,
      minAmountExclusive: '10000000',
    },
    R4: { enabled: true, weight: 20, reverseWindowMinutes: 60 },
    R5: {
      enabled: true,
      weight: 40,
      minNewRecipients: 5,
      windowMinutes: 60,
      noveltyDays: 30,
      sameOwnerExempt: true,
    },
    R6: {
      enabled: true,
      weight: 30,
      minBalancePercent: 90,
      minBalance: '1000000',
      sameOwnerExempt: true,
    },
  },
  model: {
    enabled: true,
    modelId: 'lgbm-v3-20261204',
    marks: [
      { hours: 0, threshold: 0.0016464291365832246, role: 'ADVISORY' },
      { hours: 24, threshold: 0.014607583145735136, role: 'FLAG' },
      { hours: 168, threshold: 0.014607583145735136, role: 'FLAG' },
    ],
  },
};

const EVIDENCE_BEFORE = `(source = 'RULES' AND ml_model_id IS NULL AND ml_probability IS NULL
          AND ml_threshold IS NULL AND ml_top_features IS NULL)
        OR
        (source = 'DELAYED_ML_V2' AND ml_model_id IS NOT NULL AND ml_probability IS NOT NULL
          AND ml_threshold IS NOT NULL AND ml_top_features IS NOT NULL
          AND risk_level = 'MEDIUM')`;

const EVIDENCE_AFTER = `(source = 'RULES' AND ml_model_id IS NULL AND ml_probability IS NULL
          AND ml_threshold IS NULL AND ml_top_features IS NULL)
        OR
        (source IN ('DELAYED_ML_V2', 'DELAYED_ML_V3') AND ml_model_id IS NOT NULL
          AND ml_probability IS NOT NULL AND ml_threshold IS NOT NULL
          AND ml_top_features IS NOT NULL AND risk_level = 'MEDIUM')`;

export class AddRuleSetMarkModel1795000035000 implements MigrationInterface {
  name = 'AddRuleSetMarkModel1795000035000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      DROP CONSTRAINT fraud_flags_source_check,
      DROP CONSTRAINT fraud_flags_source_evidence,
      ADD CONSTRAINT fraud_flags_source_check
        CHECK (source IN ('RULES', 'DELAYED_ML_V2', 'DELAYED_ML_V3')),
      ADD CONSTRAINT fraud_flags_source_evidence CHECK (${EVIDENCE_AFTER})`);
    await queryRunner.query(`ALTER TABLE public.delayed_risk_scores
      ADD COLUMN mark_hours smallint NOT NULL DEFAULT 24,
      ADD CONSTRAINT delayed_risk_scores_mark_hours_check CHECK (mark_hours IN (24, 168))`);
    await queryRunner.query(
      'INSERT INTO public.risk_rule_sets(version, config, created_by) VALUES (6, $1::jsonb, NULL)',
      [JSON.stringify(V6_RULE_SET_CONFIG)],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to revert rule set v6 outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to revert rule set v6 without READ COMMITTED');
    }
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.risk_decisions, public.delayed_risk_scores, public.risk_rule_sets IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.fraud_flags WHERE source = 'DELAYED_ML_V3' OR rule_set_version = 6)
      + (SELECT count(*) FROM public.delayed_risk_scores WHERE mark_hours = 168)
      + (SELECT count(*) FROM public.risk_decisions WHERE rule_set_version = 6) AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw refuse(
        'Refusing to revert rule set v6: decisions, flags or 168 h results were written under it',
      );
    }
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets DISABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query('DELETE FROM public.risk_rule_sets WHERE version = 6');
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets ENABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query(`ALTER TABLE public.delayed_risk_scores
      DROP CONSTRAINT delayed_risk_scores_mark_hours_check,
      DROP COLUMN mark_hours`);
    await queryRunner.query(`ALTER TABLE public.fraud_flags
      DROP CONSTRAINT fraud_flags_source_evidence,
      DROP CONSTRAINT fraud_flags_source_check,
      ADD CONSTRAINT fraud_flags_source_check CHECK (source IN ('RULES', 'DELAYED_ML_V2')),
      ADD CONSTRAINT fraud_flags_source_evidence CHECK (${EVIDENCE_BEFORE})`);
  }
}
