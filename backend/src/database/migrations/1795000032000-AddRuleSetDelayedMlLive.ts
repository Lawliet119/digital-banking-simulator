import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rule set version 5 = version 4 with the 24-hour model turned from a shadow into a flagger
 * (`delayedMl.shadow: false`, ML M7 after the new holdout of 2026-12-04 passed).
 *
 * Rules, weights, thresholds and the t = 0 shadow `ml` block are identical to version 4. The
 * threshold is the one frozen in `lgbm-v2-20261203.json` after the holdout (`0.10508542398757115`).
 * Under this version the worker opens a flag at t + 24h when the probability reaches the threshold
 * and the transfer has no flag yet; if a flag exists it only records the confirmation. The flag is
 * never a block: the transfer was settled long before.
 *
 * `down` refuses while any decision or flag was written under version 5.
 */
const V5_RULE_SET_CONFIG = {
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
    shadow: false,
    modelId: 'lgbm-v2-20261203',
    threshold: 0.10508542398757115,
  },
};

export class AddRuleSetDelayedMlLive1795000032000 implements MigrationInterface {
  name = 'AddRuleSetDelayedMlLive1795000032000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      'INSERT INTO public.risk_rule_sets(version, config, created_by) VALUES (5, $1::jsonb, NULL)',
      [JSON.stringify(V5_RULE_SET_CONFIG)],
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
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.risk_decisions, public.risk_rule_sets IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.risk_decisions WHERE rule_set_version = 5)
      + (SELECT count(*) FROM public.fraud_flags WHERE rule_set_version = 5) AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw Object.assign(
        new Error(
          'Refusing to revert rule set v5: decisions or flags were written under version 5',
        ),
        { code: '55000' },
      );
    }
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets DISABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query('DELETE FROM public.risk_rule_sets WHERE version = 5');
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets ENABLE TRIGGER risk_rule_sets_append_only',
    );
  }
}
