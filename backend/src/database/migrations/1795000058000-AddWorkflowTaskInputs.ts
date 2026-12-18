import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ADR-25, one form filled along the way: the values filled while a Human step is done, one row per task,
 * never changed. `workflow_instances.input` stays what the run was started with. A citizen id is masked in
 * `input` and sealed in `data`, bound to its task.
 */
export class AddWorkflowTaskInputs1795000058000 implements MigrationInterface {
  name = 'AddWorkflowTaskInputs1795000058000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(`CREATE TABLE public.workflow_task_inputs (
      task_id uuid NOT NULL,
      instance_id uuid NOT NULL,
      input jsonb NOT NULL,
      dek bytea,
      data bytea,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT workflow_task_inputs_pkey PRIMARY KEY (task_id),
      CONSTRAINT workflow_task_inputs_task_fkey FOREIGN KEY (task_id)
        REFERENCES public.workflow_tasks (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_task_inputs_instance_fkey FOREIGN KEY (instance_id)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_task_inputs_sealed_shape CHECK ((dek IS NULL) = (data IS NULL))
    )`);
    await queryRunner.query(
      'CREATE INDEX workflow_task_inputs_instance_idx ON public.workflow_task_inputs (instance_id)',
    );
    await queryRunner.query(`CREATE TRIGGER workflow_task_inputs_append_only
      BEFORE UPDATE OR DELETE ON public.workflow_task_inputs
      FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`CREATE TRIGGER workflow_task_inputs_no_truncate
      BEFORE TRUNCATE ON public.workflow_task_inputs
      FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);
    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.workflow_task_inputs TO dbs_api;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      'SELECT count(*)::int AS n FROM public.workflow_task_inputs',
    )) as { n: number }[];
    if (n > 0) {
      throw Object.assign(new Error(`Refusing to drop workflow_task_inputs: it holds ${n} rows`), {
        code: '55000',
      });
    }
    await queryRunner.query('DROP TABLE public.workflow_task_inputs');
  }
}
