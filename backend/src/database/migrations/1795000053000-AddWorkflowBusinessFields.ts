import type { MigrationInterface, QueryRunner } from 'typeorm';
import { publishSeedVersion, unpublishSeedVersion } from '../seeds/workflow-seed-versions';
import {
  COUNTER_DEPOSIT_PAYER_GRAPH,
  CREATE_STAFF_PROFILE_GRAPH,
  FRAUD_REVIEW_REASON_GRAPH,
} from '../seeds/workflow-seed.graphs';

const PLANTED = [
  ['counter-deposit', COUNTER_DEPOSIT_PAYER_GRAPH],
  ['fraud-review', FRAUD_REVIEW_REASON_GRAPH],
  ['create-staff', CREATE_STAFF_PROFILE_GRAPH],
] as const;

/**
 * The business fields of the planted workflows (ADR-25): a new published version of each, the employee
 * columns of `staff_directory`, and `workflow_instance_secrets` for the values of a run that are sealed
 * (citizen ids). Runs already waiting stay on the version they started with.
 */
export class AddWorkflowBusinessFields1795000053000 implements MigrationInterface {
  name = 'AddWorkflowBusinessFields1795000053000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`ALTER TABLE public.staff_directory
      ADD COLUMN full_name text,
      ADD COLUMN employee_code text,
      ADD COLUMN branch text`);
    await queryRunner.query(`CREATE UNIQUE INDEX staff_directory_employee_code_key
      ON public.staff_directory (lower(employee_code)) WHERE employee_code IS NOT NULL`);

    await queryRunner.query(`CREATE TABLE public.workflow_instance_secrets (
      instance_id uuid NOT NULL,
      dek bytea NOT NULL,
      data bytea NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT workflow_instance_secrets_pkey PRIMARY KEY (instance_id),
      CONSTRAINT workflow_instance_secrets_instance_id_fkey FOREIGN KEY (instance_id)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT
    )`);
    await queryRunner.query(`CREATE TRIGGER workflow_instance_secrets_append_only
      BEFORE UPDATE OR DELETE ON public.workflow_instance_secrets
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`CREATE TRIGGER workflow_instance_secrets_no_truncate
      BEFORE TRUNCATE ON public.workflow_instance_secrets
      FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.workflow_instance_secrets TO dbs_api;
        END IF;
      END $$`);

    for (const [key, graph] of PLANTED) await publishSeedVersion(queryRunner, key, graph);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      `SELECT ((SELECT count(*) FROM public.workflow_instance_secrets)
            + (SELECT count(*) FROM public.staff_directory
                WHERE full_name IS NOT NULL OR employee_code IS NOT NULL OR branch IS NOT NULL))::int AS n`,
    )) as { n: number }[];
    if (n > 0) {
      throw Object.assign(
        new Error(`Refusing to drop the workflow business fields: ${n} rows hold them`),
        { code: '55000' },
      );
    }
    for (const [key, graph] of PLANTED) await unpublishSeedVersion(queryRunner, key, graph);
    await queryRunner.query('DROP TABLE public.workflow_instance_secrets');
    await queryRunner.query('DROP INDEX public.staff_directory_employee_code_key');
    await queryRunner.query(`ALTER TABLE public.staff_directory
      DROP COLUMN full_name, DROP COLUMN employee_code, DROP COLUMN branch`);
  }
}
