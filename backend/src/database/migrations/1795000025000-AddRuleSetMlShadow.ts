import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rule set version 3 = version 2 (the tuned rules of `evaluation/configs/v4.json`) plus the shadow
 * block of the first trained model (ML M3/M4). The rules, weights and thresholds are exactly those of
 * version 2; only `ml` changes, from `{ enabled: false }` to the block below. Version 2 stays as it
 * is: `risk_rule_sets` is append-only, so a change is a new version, never an edit.
 *
 * Shadow means the worker scores each transfer with the model and records the result with the
 * decision (`risk_decisions.ml_*`, migration 1795000024000), and that is all: the score of the
 * rules, the level and the flag are those of version 2. Nothing the model says can create a flag.
 *
 * Why a migration and not the admin API: the AWS environment is rebuilt from an empty database
 * every session, and a rule set loaded by hand would be gone with it (same reason as version 2).
 *
 * Model and threshold come from `docs/components/risk/10-ml-evaluation.md`: `lgbm-v1-20261202`,
 * threshold 0.005394810875904343 (chosen on the train part, frozen). The gate of the plan is NOT met
 * on flag count (20.57 per 1,000 against 20), which is why this version is shadow only.
 *
 * The config is copied here on purpose, not imported from a file: a migration must not change when
 * a file does. A unit test (`ml-shadow-migrations.spec.ts`) keeps it equal to version 2's config
 * except for `ml`, and checks that the model file named here exists and has this threshold.
 *
 * `down` refuses while any decision or flag was written under version 3.
 */
const V5_CONFIG = {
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
  ml: {
    enabled: true,
    shadow: true,
    modelId: 'lgbm-v1-20261202',
    threshold: 0.005394810875904343,
  },
};

export class AddRuleSetMlShadow1795000025000 implements MigrationInterface {
  name = 'AddRuleSetMlShadow1795000025000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    // An explicit version 3: a database where someone already created version 3 through the admin
    // API fails here on the primary key, which is the right stop (reset that database).
    await queryRunner.query(
      'INSERT INTO public.risk_rule_sets(version, config, created_by) VALUES (3, $1::jsonb, NULL)',
      [JSON.stringify(V5_CONFIG)],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw Object.assign(new Error('Refusing to revert rule set v5 outside a transaction'), {
        code: '55000',
      });
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw Object.assign(new Error('Refusing to revert rule set v5 without READ COMMITTED'), {
        code: '55000',
      });
    }
    // The count below sees rows committed before these locks were acquired.
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.risk_decisions, public.risk_rule_sets IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.risk_decisions WHERE rule_set_version = 3)
      + (SELECT count(*) FROM public.fraud_flags WHERE rule_set_version = 3) AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw Object.assign(
        new Error(
          'Refusing to revert rule set v5: decisions or flags were written under version 3',
        ),
        { code: '55000' },
      );
    }
    // The append-only trigger blocks DELETE; the owner (the migration role) lifts it for this one
    // statement inside this transaction and puts it back before the commit.
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets DISABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query('DELETE FROM public.risk_rule_sets WHERE version = 3');
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets ENABLE TRIGGER risk_rule_sets_append_only',
    );
  }
}
