import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Rule set version 2 = the rules tuned in DBS-161 (`evaluation/configs/v4.json`). Version 1 stays as
 * seeded: `risk_rule_sets` is append-only, so a change of rules is a new version, never an edit.
 *
 * Why a migration and not the admin API: the AWS environment is rebuilt from an empty database every
 * session, and a rule set loaded by hand through the API would be gone with it. The worker reads the
 * highest version, so from this migration on a fresh database scores with the tuned rules.
 *
 * The config is copied here on purpose, not imported from the JSON file: a migration must not change
 * when the file does. A unit test (`rule-set-v4-migration.spec.ts`) keeps the two equal today.
 *
 * What changes against version 1 (the only two differences): R1 `maxTransfers` 5 -> 2 and `weight`
 * 30 -> 40, so the third transfer of one sender inside ten minutes already reaches the MEDIUM
 * threshold (40) alone; R2 `weight` 25 -> 5. Measured on the validation part: flags per 1,000
 * transfers go from 2.19 to 5.04 and recall inside the rules' scope from 36.91% to 73.15%
 * (docs/components/risk/07-tuning-rules.md).
 *
 * `down` refuses while any decision or flag was written under version 2: those rows reference it
 * (RESTRICT) and removing the version would erase which rules produced them.
 */
const V4_CONFIG = {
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
  ml: { enabled: false },
};

export class AddRuleSetV41795000023000 implements MigrationInterface {
  name = 'AddRuleSetV41795000023000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    // An explicit version 2: a database where someone already created version 2 through the admin API
    // fails here on the primary key, which is the right stop (reset that database), not a silent
    // renumbering that would put the tuned rules under another number.
    await queryRunner.query(
      'INSERT INTO public.risk_rule_sets(version, config, created_by) VALUES (2, $1::jsonb, NULL)',
      [JSON.stringify(V4_CONFIG)],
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
    // The count below sees rows committed before these locks were acquired.
    await queryRunner.query(
      'LOCK TABLE public.fraud_flags, public.risk_decisions, public.risk_rule_sets IN ACCESS EXCLUSIVE MODE',
    );
    const [{ used }] = (await queryRunner.query(`SELECT
      (SELECT count(*) FROM public.risk_decisions WHERE rule_set_version = 2)
      + (SELECT count(*) FROM public.fraud_flags WHERE rule_set_version = 2) AS used`)) as {
      used: string;
    }[];
    if (used !== '0') {
      throw Object.assign(
        new Error(
          'Refusing to revert rule set v4: decisions or flags were written under version 2',
        ),
        { code: '55000' },
      );
    }
    // The append-only trigger blocks DELETE; the owner (the migration role) lifts it for this one
    // statement inside this transaction and puts it back before the commit.
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets DISABLE TRIGGER risk_rule_sets_append_only',
    );
    await queryRunner.query('DELETE FROM public.risk_rule_sets WHERE version = 2');
    await queryRunner.query(
      'ALTER TABLE public.risk_rule_sets ENABLE TRIGGER risk_rule_sets_append_only',
    );
  }
}
