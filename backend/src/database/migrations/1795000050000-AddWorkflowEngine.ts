import type { MigrationInterface, QueryRunner } from 'typeorm';
import { COUNTER_DEPOSIT_GRAPH, CREATE_STAFF_GRAPH } from '../seeds/workflow-seed.graphs';

const refuse = (message: string) => Object.assign(new Error(message), { code: '55000' });

const TABLES = [
  'workflow_definitions',
  'workflow_versions',
  'workflow_instances',
  'workflow_tasks',
  'workflow_steps',
  'staff_directory',
] as const;

/**
 * The workflow engine (ADR-25): a graph per workflow, a version that is frozen once published, an instance
 * pinned to the version it started on, one task per human step, and an append-only step log. Also the staff
 * directory: who the operators are (email, kind maker or checker), since `users` holds neither by design.
 *
 * The database itself refuses what the service must never do:
 * - one published version per workflow, and a published graph never changes (`workflow_versions_freeze`);
 * - a task is never assigned to whoever started its instance (`workflow_tasks_not_starter`) and is decided
 *   once (`workflow_tasks_decide_once`, plus the shape CHECK: DONE has a decision and a time, OPEN has neither);
 * - an operator always has a kind and nobody else has one, and `staff_directory` is append-only for the API:
 *   the kind chosen when the account is created is never changed.
 * Nothing is deleted or truncated, by anyone (`forbid_mutation`). `down` refuses once there is evidence.
 *
 * Two workflows are planted, already published: `create-staff` (admin only) and `counter-deposit` (operator
 * of kind maker; above the deposit approval threshold a checker named at the start must approve).
 */
export class AddWorkflowEngine1795000050000 implements MigrationInterface {
  name = 'AddWorkflowEngine1795000050000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");

    await queryRunner.query(`CREATE TABLE public.workflow_definitions (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      key text NOT NULL,
      name text NOT NULL,
      description text NOT NULL DEFAULT '',
      start_roles text[] NOT NULL,
      start_kind text,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT workflow_definitions_pkey PRIMARY KEY (id),
      CONSTRAINT workflow_definitions_key_key UNIQUE (key),
      CONSTRAINT workflow_definitions_created_by_fkey FOREIGN KEY (created_by)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_definitions_key_shape CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
      CONSTRAINT workflow_definitions_start_roles_check CHECK (
        cardinality(start_roles) > 0 AND start_roles <@ ARRAY['operator', 'auditor', 'admin']::text[]
      ),
      CONSTRAINT workflow_definitions_start_kind_check CHECK (start_kind IS NULL OR start_kind IN ('maker', 'checker'))
    )`);

    await queryRunner.query(`CREATE TABLE public.workflow_versions (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      definition_id uuid NOT NULL,
      version integer NOT NULL,
      status text NOT NULL DEFAULT 'draft',
      graph jsonb NOT NULL,
      created_by uuid,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      published_at timestamptz,
      CONSTRAINT workflow_versions_pkey PRIMARY KEY (id),
      CONSTRAINT workflow_versions_definition_fkey FOREIGN KEY (definition_id)
        REFERENCES public.workflow_definitions (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_versions_created_by_fkey FOREIGN KEY (created_by)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_versions_version_key UNIQUE (definition_id, version),
      CONSTRAINT workflow_versions_version_check CHECK (version > 0),
      CONSTRAINT workflow_versions_status_check CHECK (status IN ('draft', 'published', 'inactive')),
      CONSTRAINT workflow_versions_published_shape CHECK ((status = 'draft') = (published_at IS NULL))
    )`);
    await queryRunner.query(`CREATE UNIQUE INDEX workflow_versions_one_published
      ON public.workflow_versions (definition_id) WHERE status = 'published'`);
    await queryRunner.query(`CREATE FUNCTION public.workflow_versions_freeze() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id <> OLD.id OR NEW.definition_id <> OLD.definition_id OR NEW.version <> OLD.version
          OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'workflow version % keeps its identity', OLD.id USING ERRCODE = '42501';
        END IF;
        IF OLD.status <> 'draft' AND NEW.graph IS DISTINCT FROM OLD.graph THEN
          RAISE EXCEPTION 'workflow version % is published: its graph never changes', OLD.id USING ERRCODE = '42501';
        END IF;
        IF NEW.status <> OLD.status AND NOT (
          (OLD.status = 'draft' AND NEW.status = 'published')
          OR (OLD.status = 'published' AND NEW.status = 'inactive')
        ) THEN
          RAISE EXCEPTION 'workflow version % goes draft, published, inactive, in that order', OLD.id USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await queryRunner.query(`CREATE TRIGGER workflow_versions_freeze
      BEFORE UPDATE ON public.workflow_versions
      FOR EACH ROW EXECUTE FUNCTION public.workflow_versions_freeze()`);

    await queryRunner.query(`CREATE TABLE public.workflow_instances (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      version_id uuid NOT NULL,
      started_by uuid NOT NULL,
      status text NOT NULL,
      input jsonb NOT NULL DEFAULT '{}'::jsonb,
      context jsonb NOT NULL DEFAULT '{}'::jsonb,
      current_node text,
      idempotency_key text NOT NULL,
      error_code text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      finished_at timestamptz,
      CONSTRAINT workflow_instances_pkey PRIMARY KEY (id),
      CONSTRAINT workflow_instances_version_fkey FOREIGN KEY (version_id)
        REFERENCES public.workflow_versions (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_instances_started_by_fkey FOREIGN KEY (started_by)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_instances_idem_key UNIQUE (started_by, idempotency_key),
      CONSTRAINT workflow_instances_status_check CHECK (
        status IN ('RUNNING', 'WAITING', 'COMPLETED', 'REJECTED', 'FAILED')
      ),
      CONSTRAINT workflow_instances_finished_shape CHECK (
        (status IN ('COMPLETED', 'REJECTED', 'FAILED')) = (finished_at IS NOT NULL)
      )
    )`);
    await queryRunner.query(
      'CREATE INDEX workflow_instances_started_by_idx ON public.workflow_instances (started_by, created_at DESC)',
    );

    await queryRunner.query(`CREATE TABLE public.workflow_tasks (
      id uuid NOT NULL DEFAULT gen_random_uuid(),
      instance_id uuid NOT NULL,
      node_id text NOT NULL,
      assignee_id uuid NOT NULL,
      status text NOT NULL DEFAULT 'OPEN',
      decision text,
      note text,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      decided_at timestamptz,
      CONSTRAINT workflow_tasks_pkey PRIMARY KEY (id),
      CONSTRAINT workflow_tasks_instance_fkey FOREIGN KEY (instance_id)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_tasks_assignee_fkey FOREIGN KEY (assignee_id)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT workflow_tasks_one_per_node UNIQUE (instance_id, node_id),
      CONSTRAINT workflow_tasks_status_check CHECK (status IN ('OPEN', 'DONE')),
      CONSTRAINT workflow_tasks_decision_check CHECK (decision IS NULL OR decision IN ('approved', 'rejected')),
      CONSTRAINT workflow_tasks_decision_shape CHECK (
        (status = 'DONE') = (decision IS NOT NULL AND decided_at IS NOT NULL)
      )
    )`);
    await queryRunner.query(
      'CREATE INDEX workflow_tasks_assignee_idx ON public.workflow_tasks (assignee_id, status, created_at DESC)',
    );
    await queryRunner.query(`CREATE FUNCTION public.workflow_tasks_not_starter() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS (
          SELECT 1 FROM public.workflow_instances i WHERE i.id = NEW.instance_id AND i.started_by = NEW.assignee_id
        ) THEN
          RAISE EXCEPTION 'a task is never assigned to whoever started the instance' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await queryRunner.query(`CREATE TRIGGER workflow_tasks_not_starter
      BEFORE INSERT ON public.workflow_tasks
      FOR EACH ROW EXECUTE FUNCTION public.workflow_tasks_not_starter()`);
    await queryRunner.query(`CREATE FUNCTION public.workflow_tasks_decide_once() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.status <> 'OPEN'
          OR NEW.id <> OLD.id OR NEW.instance_id <> OLD.instance_id OR NEW.node_id <> OLD.node_id
          OR NEW.assignee_id <> OLD.assignee_id OR NEW.created_at <> OLD.created_at THEN
          RAISE EXCEPTION 'workflow task % is decided once', OLD.id USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
      END;
      $$`);
    await queryRunner.query(`CREATE TRIGGER workflow_tasks_decide_once
      BEFORE UPDATE ON public.workflow_tasks
      FOR EACH ROW EXECUTE FUNCTION public.workflow_tasks_decide_once()`);

    await queryRunner.query(`CREATE TABLE public.workflow_steps (
      id bigint GENERATED ALWAYS AS IDENTITY,
      instance_id uuid NOT NULL,
      node_id text NOT NULL,
      node_type text NOT NULL,
      outcome text NOT NULL,
      error_code text,
      at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT workflow_steps_pkey PRIMARY KEY (id),
      CONSTRAINT workflow_steps_instance_fkey FOREIGN KEY (instance_id)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT
    )`);
    await queryRunner.query(
      'CREATE INDEX workflow_steps_instance_idx ON public.workflow_steps (instance_id, id)',
    );

    await queryRunner.query(`CREATE TABLE public.staff_directory (
      user_id uuid NOT NULL,
      email text NOT NULL,
      role text NOT NULL,
      kind text,
      created_via_instance uuid,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT staff_directory_pkey PRIMARY KEY (user_id),
      CONSTRAINT staff_directory_user_fkey FOREIGN KEY (user_id)
        REFERENCES public.users (id) ON DELETE RESTRICT,
      CONSTRAINT staff_directory_instance_fkey FOREIGN KEY (created_via_instance)
        REFERENCES public.workflow_instances (id) ON DELETE RESTRICT,
      CONSTRAINT staff_directory_role_check CHECK (role IN ('operator', 'auditor', 'admin')),
      CONSTRAINT staff_directory_kind_check CHECK (kind IS NULL OR kind IN ('maker', 'checker')),
      CONSTRAINT staff_directory_kind_shape CHECK ((role = 'operator') = (kind IS NOT NULL))
    )`);
    await queryRunner.query(
      'CREATE UNIQUE INDEX staff_directory_email_key ON public.staff_directory (lower(email))',
    );

    for (const table of TABLES) {
      await queryRunner.query(`CREATE TRIGGER ${table}_no_delete
        BEFORE DELETE ON public.${table}
        FOR EACH ROW EXECUTE FUNCTION public.forbid_mutation()`);
      await queryRunner.query(`CREATE TRIGGER ${table}_no_truncate
        BEFORE TRUNCATE ON public.${table}
        FOR EACH STATEMENT EXECUTE FUNCTION public.forbid_mutation()`);
    }

    // The two workflows, already published. Created by nobody: they are part of the system.
    const plant = async (
      key: string,
      name: string,
      description: string,
      roles: string[],
      kind: string | null,
      graph: unknown,
    ): Promise<void> => {
      const rows = (await queryRunner.query(
        `INSERT INTO public.workflow_definitions (key, name, description, start_roles, start_kind)
         VALUES ($1, $2, $3, $4::text[], $5) RETURNING id`,
        [key, name, description, roles, kind],
      )) as { id: string }[];
      await queryRunner.query(
        `INSERT INTO public.workflow_versions (definition_id, version, status, graph, published_at)
         VALUES ($1, 1, 'published', $2::jsonb, clock_timestamp())`,
        [rows[0].id, JSON.stringify(graph)],
      );
    };
    await plant(
      'create-staff',
      'Tạo tài khoản nhân viên',
      'Tạo người dùng nhân viên',
      ['admin'],
      null,
      CREATE_STAFF_GRAPH,
    );
    await plant(
      'counter-deposit',
      'Nạp tiền tại quầy',
      'Nạp tiền vào tài khoản khách',
      ['operator'],
      'maker',
      COUNTER_DEPOSIT_GRAPH,
    );

    await queryRunner.query(`DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_api') THEN
          GRANT SELECT, INSERT ON public.workflow_definitions, public.workflow_versions,
            public.workflow_instances, public.workflow_tasks, public.workflow_steps,
            public.staff_directory TO dbs_api;
          GRANT UPDATE (graph, status, published_at) ON public.workflow_versions TO dbs_api;
          GRANT UPDATE (status, context, current_node, error_code, finished_at) ON public.workflow_instances TO dbs_api;
          GRANT UPDATE (status, decision, note, decided_at) ON public.workflow_tasks TO dbs_api;
          GRANT USAGE ON SEQUENCE public.workflow_steps_id_seq TO dbs_api;
        END IF;
        IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'dbs_readonly') THEN
          -- Not the typed values (emails, account numbers, amounts: input, context) nor the free-text note.
          GRANT SELECT ON public.workflow_definitions, public.workflow_versions, public.workflow_steps TO dbs_readonly;
          GRANT SELECT (id, version_id, started_by, status, current_node, idempotency_key, error_code, created_at, finished_at)
            ON public.workflow_instances TO dbs_readonly;
          GRANT SELECT (id, instance_id, node_id, assignee_id, status, decision, created_at, decided_at)
            ON public.workflow_tasks TO dbs_readonly;
        END IF;
      END $$`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ n }] = (await queryRunner.query(
      `SELECT ((SELECT count(*) FROM public.workflow_instances)
            + (SELECT count(*) FROM public.staff_directory)
            + (SELECT count(*) FROM public.workflow_versions WHERE created_by IS NOT NULL))::int AS n`,
    )) as { n: number }[];
    if (n > 0) {
      throw refuse(`Refusing to drop the workflow engine: ${n} rows are evidence of who did what`);
    }
    for (const table of [...TABLES].reverse()) {
      await queryRunner.query(`DROP TRIGGER IF EXISTS ${table}_no_delete ON public.${table}`);
      await queryRunner.query(`DROP TRIGGER IF EXISTS ${table}_no_truncate ON public.${table}`);
    }
    // The planted rows are not evidence: nothing but the migration wrote them.
    await queryRunner.query('DROP TABLE public.staff_directory');
    await queryRunner.query('DROP TABLE public.workflow_steps');
    await queryRunner.query('DROP TABLE public.workflow_tasks');
    await queryRunner.query('DROP FUNCTION public.workflow_tasks_decide_once()');
    await queryRunner.query('DROP FUNCTION public.workflow_tasks_not_starter()');
    await queryRunner.query('DROP TABLE public.workflow_instances');
    await queryRunner.query('DROP TABLE public.workflow_versions');
    await queryRunner.query('DROP FUNCTION public.workflow_versions_freeze()');
    await queryRunner.query('DROP TABLE public.workflow_definitions');
  }
}
