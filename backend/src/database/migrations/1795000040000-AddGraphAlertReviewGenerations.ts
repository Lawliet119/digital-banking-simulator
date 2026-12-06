import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * Report đánh giá ML M10 P3 (BL-474): a REVIEWED ring can be unlocked and its alert reopened, and the trail
 * stays append-only. `graph_alert_reviews` keeps one row per conclusion, now numbered by `generation`:
 * - `UNIQUE (alert_id)` becomes `UNIQUE (alert_id, generation)`: one conclusion per generation, so two
 *   concurrent reviews (or reopens) of the same alert still give one row and one 409;
 * - a new status `REOPENED` ends a `REVIEWED` generation; the next conclusion is the next generation.
 * The effective status is the latest row (`REOPENED` reads as the alert's own `OPEN`). Rows written before
 * keep generation 0. The append-only triggers and the grants are unchanged (INSERT covers the new column).
 *
 * `down()` refuses once an alert has a second generation: going back would lose a conclusion.
 */
export class AddGraphAlertReviewGenerations1795000040000 implements MigrationInterface {
  name = 'AddGraphAlertReviewGenerations1795000040000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`ALTER TABLE public.graph_alert_reviews
      ADD COLUMN generation int NOT NULL DEFAULT 0,
      ADD CONSTRAINT graph_alert_reviews_generation_check CHECK (generation >= 0),
      DROP CONSTRAINT graph_alert_reviews_alert_id_key,
      ADD CONSTRAINT graph_alert_reviews_alert_generation_key UNIQUE (alert_id, generation),
      DROP CONSTRAINT graph_alert_reviews_status_check,
      ADD CONSTRAINT graph_alert_reviews_status_check
        CHECK (status IN ('REVIEWED', 'DISMISSED', 'REOPENED'))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      'SELECT count(*)::int AS n FROM public.graph_alert_reviews WHERE generation > 0',
    )) as { n: number }[];
    if (n > 0) {
      throw refuse(`Refusing to drop generations: ${n} review rows are past generation 0`);
    }
    await queryRunner.query(`ALTER TABLE public.graph_alert_reviews
      DROP CONSTRAINT graph_alert_reviews_status_check,
      ADD CONSTRAINT graph_alert_reviews_status_check CHECK (status IN ('REVIEWED', 'DISMISSED')),
      DROP CONSTRAINT graph_alert_reviews_alert_generation_key,
      ADD CONSTRAINT graph_alert_reviews_alert_id_key UNIQUE (alert_id),
      DROP CONSTRAINT graph_alert_reviews_generation_check,
      DROP COLUMN generation`);
  }
}
