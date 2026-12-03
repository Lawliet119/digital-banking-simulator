import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rule set version 4 = version 3 plus the 24-hour delayed shadow ML v2 model (`lgbm-v2-20261203`,
 * 20 features: 15 historical + 5 Neo4j graph features, ML M7).
 *
 * Rules, weights, thresholds and t=0 shadow `ml` remain identical to version 3. The `delayedMl`
 * block runs strictly in shadow mode (`shadow: true`), writing to append-only `delayed_risk_scores`
 * without altering `risk_decisions` or `fraud_flags`.
 *
 * `down` refuses while any decision or flag uses version 4 or any delayed score was recorded by
 * `lgbm-v2-20261203`.
 */
const V4_RULE_SET_CONFIG = {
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
  delayedMl: {
    enabled: true,
    shadow: true,
    modelId: 'lgbm-v2-20261203',
    threshold: 0.006686610204244068,
  },
};

export class AddRuleSetDelayedMlV21795000030000 implements MigrationInterface {
  name = 'AddRuleSetDelayedMlV21795000030000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      'INSERT INTO public.risk_rule_sets(version, config, created_by) VALUES (4, $1::jsonb, NULL)',
      [JSON.stringify(V4_RULE_SET_CONFIG)],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw Object.assign(new Error('Refusing to revert rule set v4 outside a transaction'), {
        code: '55000',
      });
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw Object.assign(new Error('Refusing to revert rule set v4 without READ COMMITTED'), {
        code: '55000',
      });
    }
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.risk_decisions, public.delayed_risk_scores, public.risk_rule_sets IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.risk_decisions WHERE rule_set_version = 4)
      + (SELECT count(*) FROM public.fraud_flags WHERE rule_set_version = 4)
      + (SELECT count(*) FROM public.delayed_risk_scores WHERE model_id = 'lgbm-v2-20261203') AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw Object.assign(
        new Error(
          'Refusing to revert rule set v4: decisions, flags or delayed scores were written under version 4',
        ),
        { code: '55000' },
      );
    }
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets DISABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query('DELETE FROM public.risk_rule_sets WHERE version = 4');
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets ENABLE TRIGGER risk_rule_sets_append_only',
    );
  }
}
