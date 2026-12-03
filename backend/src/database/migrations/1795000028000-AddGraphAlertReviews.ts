import type { MigrationInterface, QueryRunner } from 'typeorm';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

/**
 * Graph layer, step G4: append-only review trail for `graph_alerts`.
 *
 * `graph_alerts` itself stays strictly append-only (plan §7): rather than mutating its `status`
 * column, an operator's conclusion (`REVIEWED` or `DISMISSED`) is recorded once in
 * `graph_alert_reviews` (unique on `alert_id`, guarded by `forbid_mutation()`). The effective
 * status of an alert is `COALESCE(r.status, a.status)`.
 */
export class AddGraphAlertReviews1795000028000 implements MigrationInterface {
  name = 'AddGraphAlertReviews1795000028000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`CREATE TABLE public.graph_alert_reviews (
      id bigint GENERATED ALWAYS AS IDENTITY,
      alert_id bigint NOT NULL,
      status text NOT NULL,
      reviewed_by uuid NOT NULL,
      note text,
      reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT graph_alert_reviews_pkey PRIMARY KEY (id),
      CONSTRAINT graph_alert_reviews_alert_id_key UNIQUE (alert_id),
      CONSTRAINT graph_alert_reviews_alert_id_fkey FOREIGN KEY (alert_id)
        REFERENCES public.graph_alerts(id) ON DELETE RESTRICT,
      CONSTRAINT graph_alert_reviews_reviewed_by_fkey FOREIGN KEY (reviewed_by)
        REFERENCES public.users(id) ON DELETE RESTRICT,
      CONSTRAINT graph_alert_reviews_status_check CHECK (status IN ('REVIEWED', 'DISMISSED')),
      CONSTRAINT graph_alert_reviews_note_check CHECK (note IS NULL OR char_length(note) <= 500)
    )`);

    await queryRunner.query(`CREATE TRIGGER graph_alert_reviews_append_only
      BEFORE UPDATE OR DELETE ON public.graph_alert_reviews
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`CREATE TRIGGER graph_alert_reviews_no_truncate
      BEFORE TRUNCATE ON public.graph_alert_reviews
      FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.graph_alert_reviews TO dbs_api;
          GRANT USAGE, SELECT ON SEQUENCE public.graph_alert_reviews_id_seq TO dbs_api;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_worker') THEN
          GRANT SELECT ON public.graph_alert_reviews TO dbs_worker;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    if (!queryRunner.isTransactionActive) {
      throw refuse('Refusing to drop graph_alert_reviews outside a transaction');
    }
    const [{ isolation }] = (await queryRunner.query(
      "SELECT current_setting('transaction_isolation') AS isolation",
    )) as { isolation: string }[];
    if (isolation !== 'read committed') {
      throw refuse('Refusing to drop graph_alert_reviews without READ COMMITTED');
    }
    await queryRunner.query('LOCK TABLE public.graph_alert_reviews IN ACCESS EXCLUSIVE MODE');
    const [{ used }] = (await queryRunner.query(
      'SELECT count(*) AS used FROM public.graph_alert_reviews',
    )) as { used: string }[];
    if (used !== '0') {
      throw refuse('Refusing to drop graph_alert_reviews: it holds operator conclusions');
    }
    await queryRunner.query('DROP TABLE public.graph_alert_reviews');
  }
}
