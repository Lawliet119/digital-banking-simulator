import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * ML M4: what the model said about a transfer, stored with the decision of that transfer.
 *
 *   - `ml_model_id`: the model that scored it (the `modelId` of its file);
 *   - `ml_probability`: its probability in [0, 1]. NaN and the infinities fail "<= 1" because
 *     PostgreSQL orders NaN above every number;
 *   - `ml_top_features`: the (at most three) features that moved the score most, as
 *     `[{"feature", "label", "contribution"}]`.
 *
 * The three are all NULL (no model ran for this decision) or all set. They only describe: in shadow
 * mode nothing here changes `rule_score`, a level or a flag, and `fraud_flags.score` stays equal to
 * `rule_score` (the trigger of RemoveExternalAi is untouched).
 *
 * `risk_decisions` is append-only; adding a column is a schema change, not an UPDATE, so its trigger
 * does not fire. Existing decisions keep NULL in all three. `dbs_worker` already has INSERT on the
 * whole table and `dbs_api` SELECT, so the new columns need no new grant.
 *
 * `down` refuses while any decision carries a model result: dropping the columns would erase what
 * the model said about a transfer, and a decision is evidence.
 */
export class AddMlDecisionColumns1795000024000 implements MigrationInterface {
  name = 'AddMlDecisionColumns1795000024000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.risk_decisions
      ADD COLUMN ml_model_id text,
      ADD COLUMN ml_probability double precision,
      ADD COLUMN ml_top_features jsonb,
      ADD CONSTRAINT risk_decisions_ml_model_id_check
        CHECK (ml_model_id IS NULL OR ml_model_id ~ '^[a-z0-9][a-z0-9._-]{2,63}$'),
      ADD CONSTRAINT risk_decisions_ml_probability_check
        CHECK (ml_probability IS NULL OR (ml_probability >= 0 AND ml_probability <= 1)),
      ADD CONSTRAINT risk_decisions_ml_top_features_check
        CHECK (ml_top_features IS NULL
          OR (jsonb_typeof(ml_top_features) = 'array'
              AND jsonb_array_length(ml_top_features) BETWEEN 1 AND 3)),
      ADD CONSTRAINT risk_decisions_ml_all_or_none CHECK (
        (ml_model_id IS NULL)::int + (ml_probability IS NULL)::int
          + (ml_top_features IS NULL)::int IN (0, 3))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to drop the ML columns of risk_decisions outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to drop the ML columns of risk_decisions without READ COMMITTED');
    }
    // The count below sees rows committed before this lock was acquired.
    await queryRunner.query('LOCK TABLE public.risk_decisions IN ACCESS EXCLUSIVE MODE');
    const [{ used }] = (await queryRunner.query(
      'SELECT count(*) AS used FROM public.risk_decisions WHERE ml_model_id IS NOT NULL',
    )) as { used: string }[];
    if (used !== '0') {
      throw refuse('Refusing to drop the ML columns: decisions carry a model result');
    }
    await queryRunner.query(`ALTER TABLE public.risk_decisions
      DROP COLUMN ml_model_id,
      DROP COLUMN ml_probability,
      DROP COLUMN ml_top_features`);
  }
}
