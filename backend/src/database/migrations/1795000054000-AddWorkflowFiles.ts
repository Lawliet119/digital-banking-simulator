import type { MigrationInterface, QueryRunner } from 'typeorm';
import { publishSeedVersion, unpublishSeedVersion } from '../seeds/workflow-seed-versions';
import {
  COUNTER_DEPOSIT_FILES_GRAPH,
  FRAUD_REVIEW_FILES_GRAPH,
} from '../seeds/workflow-seed.graphs';

const PLANTED = [
  ['counter-deposit', COUNTER_DEPOSIT_FILES_GRAPH],
  ['fraud-review', FRAUD_REVIEW_FILES_GRAPH],
] as const;

/**
 * Attachments of workflow runs (ADR-25): the `workflow_files` records (the bytes live in file storage)
 * and new published versions of the two planted workflows that ask for documents. A record is bound to
 * a run once and never changes afterwards.
 */
export class AddWorkflowFiles1795000054000 implements MigrationInterface {
  name = 'AddWorkflowFiles1795000054000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`CREATE TABLE public.workflow_files (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      uploaded_by uuid NOT NULL,
      name text NOT NULL,
      content_type text NOT NULL,
      size_bytes integer NOT NULL,
      sha256 text NOT NULL,
      storage_key text NOT NULL,
      instance_id uuid,
      field_key text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT workflow_files_pkey PRIMARY KEY (id),
      CONSTRAINT workflow_files_uploaded_by_fkey FOREIGN KEY (uploaded_by)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_files_instance_id_fkey FOREIGN KEY (instance_id)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_files_bound_check CHECK ((instance_id IS NULL) = (field_key IS NULL)),
      CONSTRAINT workflow_files_size_check CHECK (size_bytes > 0),
      CONSTRAINT workflow_files_type_check
        CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg')),
      CONSTRAINT workflow_files_storage_key_key UNIQUE (storage_key)
    )`);
    await queryRunner.query(
      `CREATE INDEX workflow_files_instance_idx ON public.workflow_files (instance_id)`,
    );
    // The one change a record ever sees: unbound -> bound to a run.
    await queryRunner.query(`CREATE FUNCTION public.workflow_files_freeze() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.instance_id IS NULL AND NEW.instance_id IS NOT NULL
           AND (NEW.id, NEW.uploaded_by, NEW.name, NEW.content_type, NEW.size_bytes, NEW.sha256,
                NEW.storage_key, NEW.created_at)
             = (OLD.id, OLD.uploaded_by, OLD.name, OLD.content_type, OLD.size_bytes, OLD.sha256,
                OLD.storage_key, OLD.created_at) THEN
          RETURN NEW;
        END IF;
        RAISE EXCEPTION 'workflow_files: a file record is bound once and never changed'
          USING ERRCODE = 'restrict_violation';
      END $$`);
    await queryRunner.query(`CREATE TRIGGER workflow_files_freeze
      BEFORE UPDATE ON public.workflow_files
      FOR EACH ROW EXECUTE FUNCTION public.workflow_files_freeze()`);
    await queryRunner.query(`CREATE TRIGGER workflow_files_no_delete
      BEFORE DELETE ON public.workflow_files
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`CREATE TRIGGER workflow_files_no_truncate
      BEFORE TRUNCATE ON public.workflow_files
      FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.workflow_files TO dbs_api;
          GRANT UPDATE (instance_id, field_key) ON public.workflow_files TO dbs_api;
        END IF;
      END $$`);

    for (const [key, graph] of PLANTED) await publishSeedVersion(queryRunner, key, graph);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      `SELECT count(*)::int AS n FROM public.workflow_files`,
    )) as { n: number }[];
    if (n > 0) {
      throw Object.assign(new Error(`Refusing to drop workflow_files: it holds ${n} rows`), {
        code: '55000',
      });
    }
    for (const [key, graph] of PLANTED) await unpublishSeedVersion(queryRunner, key, graph);
    await queryRunner.query('DROP TABLE public.workflow_files');
    await queryRunner.query('DROP FUNCTION public.workflow_files_freeze()');
  }
}
