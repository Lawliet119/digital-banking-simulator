import type { MigrationInterface, QueryRunner } from 'typeorm';
import { FRAUD_REVIEW_GRAPH } from '../seeds/workflow-seed.graphs';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

const REASONS_BEFORE = `'CONFIRMED_FRAUD', 'SUSPICIOUS_ACTIVITY', 'CUSTOMER_REQUEST', 'COMPLIANCE_HOLD', 'OPERATOR_LOCK'`;

/**
 * Locking a customer account goes through the `fraud-review` workflow (ADR-26). A review lock is
 * `status = LOCKED` with `lock_reason = 'UNDER_REVIEW'`, and `review_instance_id` names the run holding it:
 * only that run makes the lock permanent or lifts it.
 *
 * The database keeps the three moves a lock may make, for every role including the API's own
 * (`accounts_lock_transition`): ACTIVE to a review lock, a review lock to `CONFIRMED_FRAUD`, a review lock to
 * ACTIVE. Every other change of `status` or `lock_reason` is refused (42501), so a permanent lock is neither
 * lifted nor relabelled as a review lock first. A lock from before this migration is permanent too.
 *
 * `down` refuses while a review lock exists or once the workflow has been used.
 */
export class AddFraudReviewLock1795000051000 implements MigrationInterface {
  name = 'AddFraudReviewLock1795000051000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`ALTER TABLE public.accounts
      DROP CONSTRAINT accounts_lock_reason_check,
      ADD CONSTRAINT accounts_lock_reason_check
        CHECK (lock_reason IN (${REASONS_BEFORE}, 'UNDER_REVIEW')) NOT VALID,
      ADD COLUMN review_instance_id uuid,
      ADD CONSTRAINT accounts_review_instance_fkey FOREIGN KEY (review_instance_id)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT,
      ADD CONSTRAINT accounts_review_instance_check
        CHECK (review_instance_id IS NULL OR (lock_reason IS NOT NULL AND lock_reason = 'UNDER_REVIEW'))`);
    await queryRunner.query(
      'ALTER TABLE public.accounts VALIDATE CONSTRAINT accounts_lock_reason_check',
    );
    // The engine asks "does this run still hold a lock?" every time a run ends.
    await queryRunner.query(`CREATE INDEX accounts_review_instance_idx
      ON public.accounts (review_instance_id) WHERE review_instance_id IS NOT NULL`);

    await queryRunner.query(`CREATE FUNCTION public.accounts_lock_transition() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF (OLD.status = 'ACTIVE' AND NEW.status = 'LOCKED'
              AND NEW.lock_reason IS NOT DISTINCT FROM 'UNDER_REVIEW')
          OR (OLD.status = 'LOCKED' AND OLD.lock_reason IS NOT DISTINCT FROM 'UNDER_REVIEW' AND (
                (NEW.status = 'LOCKED' AND NEW.lock_reason IS NOT DISTINCT FROM 'CONFIRMED_FRAUD')
                OR (NEW.status = 'ACTIVE' AND NEW.lock_reason IS NULL)))
        THEN
          RETURN NEW;
        END IF;
        RAISE EXCEPTION 'the lock of account % cannot change this way', OLD.id USING ERRCODE = '42501';
      END;
      $$`);
    await queryRunner.query(`CREATE TRIGGER accounts_lock_transition
      BEFORE UPDATE OF status, lock_reason ON public.accounts
      FOR EACH ROW
      WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.lock_reason IS DISTINCT FROM NEW.lock_reason)
      EXECUTE FUNCTION public.accounts_lock_transition()`);

    const [{ id }] = (await queryRunner.query(
      `INSERT INTO public.workflow_definitions (key, name, description, start_roles, start_kind)
       VALUES ('fraud-review', 'Khóa tài khoản', 'Khóa xem xét, checker chọn khóa thật hoặc bỏ khóa',
               ARRAY['operator'], 'maker') RETURNING id`,
    )) as { id: string }[];
    await queryRunner.query(
      `INSERT INTO public.workflow_versions (definition_id, version, status, graph, published_at)
       VALUES ($1, 1, 'published', $2::jsonb, clock_timestamp())`,
      [id, JSON.stringify(FRAUD_REVIEW_GRAPH)],
    );

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT UPDATE (review_instance_id) ON public.accounts TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      `SELECT ((SELECT count(*) FROM public.accounts WHERE lock_reason = 'UNDER_REVIEW')
            + (SELECT count(*) FROM public.workflow_instances i
                 JOIN public.workflow_versions v ON v.id = i.version_id
                 JOIN public.workflow_definitions d ON d.id = v.definition_id
                WHERE d.key = 'fraud-review'))::int AS n`,
    )) as { n: number }[];
    if (n > 0) {
      throw refuse(`Refusing to drop the fraud review lock: ${n} accounts or runs depend on it`);
    }
    // The planted rows are not evidence: nothing but the migration wrote them.
    await queryRunner.query(
      'ALTER TABLE public.workflow_versions DISABLE TRIGGER workflow_versions_no_delete',
    );
    await queryRunner.query(
      'ALTER TABLE public.workflow_definitions DISABLE TRIGGER workflow_definitions_no_delete',
    );
    await queryRunner.query(`DELETE FROM public.workflow_versions
      WHERE definition_id IN (SELECT id FROM public.workflow_definitions WHERE key = 'fraud-review')`);
    await queryRunner.query(`DELETE FROM public.workflow_definitions WHERE key = 'fraud-review'`);
    await queryRunner.query(
      'ALTER TABLE public.workflow_definitions ENABLE TRIGGER workflow_definitions_no_delete',
    );
    await queryRunner.query(
      'ALTER TABLE public.workflow_versions ENABLE TRIGGER workflow_versions_no_delete',
    );

    await queryRunner.query('DROP TRIGGER accounts_lock_transition ON public.accounts');
    await queryRunner.query('DROP FUNCTION public.accounts_lock_transition()');
    await queryRunner.query('DROP INDEX public.accounts_review_instance_idx');
    await queryRunner.query(`ALTER TABLE public.accounts
      DROP CONSTRAINT accounts_review_instance_check,
      DROP CONSTRAINT accounts_review_instance_fkey,
      DROP COLUMN review_instance_id,
      DROP CONSTRAINT accounts_lock_reason_check,
      ADD CONSTRAINT accounts_lock_reason_check CHECK (lock_reason IN (${REASONS_BEFORE}))`);
  }
}
