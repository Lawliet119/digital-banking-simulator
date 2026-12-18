import type { MigrationInterface, QueryRunner } from 'typeorm';
import { DISPUTE_GRAPH } from '../seeds/workflow-seed.graphs';

/**
 * The workflow a customer starts to have a transfer looked into (ADR-28). Customers become a role that may
 * start a workflow; the admin API still does not offer it.
 */
export class AddTransferDispute1795000059000 implements MigrationInterface {
  name = 'AddTransferDispute1795000059000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    await queryRunner.query(
      'ALTER TABLE public.workflow_definitions DROP CONSTRAINT workflow_definitions_start_roles_check',
    );
    await queryRunner.query(`ALTER TABLE public.workflow_definitions
      ADD CONSTRAINT workflow_definitions_start_roles_check CHECK (
        cardinality(start_roles) > 0
        AND start_roles <@ ARRAY['operator', 'auditor', 'admin', 'customer']::text[])`);
    const rows = (await queryRunner.query(
      `INSERT INTO public.workflow_definitions (key, name, description, start_roles)
       VALUES ('dispute', 'Tra soát giao dịch', 'Khách đề nghị tra soát một giao dịch đã chuyển',
               ARRAY['customer'])
       RETURNING id`,
    )) as { id: string }[];
    await queryRunner.query(
      `INSERT INTO public.workflow_versions (definition_id, version, status, graph, published_at)
       VALUES ($1, 1, 'published', $2::jsonb, clock_timestamp())`,
      [rows[0].id, JSON.stringify(DISPUTE_GRAPH)],
    );
    // The receipt of a transfer asks for the caller's runs about it.
    await queryRunner.query(`CREATE INDEX workflow_instances_dispute_idx
      ON public.workflow_instances (started_by, (input ->> 'transferId'))
      WHERE (input ->> 'transferId') IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("SET LOCAL lock_timeout = '5s'");
    const [{ runs }] = (await queryRunner.query(
      `SELECT count(*)::int AS runs FROM public.workflow_instances i
         JOIN public.workflow_versions v ON v.id = i.version_id
         JOIN public.workflow_definitions d ON d.id = v.definition_id
        WHERE d.key = 'dispute'`,
    )) as { runs: number }[];
    if (runs > 0) {
      throw Object.assign(
        new Error(`Refusing to remove the dispute workflow: ${runs} runs are pinned to it`),
        { code: '55000' },
      );
    }
    await queryRunner.query('DROP INDEX public.workflow_instances_dispute_idx');
    for (const table of ['workflow_versions', 'workflow_definitions']) {
      await queryRunner.query(`ALTER TABLE public.${table} DISABLE TRIGGER ${table}_no_delete`);
    }
    await queryRunner.query(
      `DELETE FROM public.workflow_versions
        WHERE definition_id = (SELECT id FROM public.workflow_definitions WHERE key = 'dispute')`,
    );
    await queryRunner.query("DELETE FROM public.workflow_definitions WHERE key = 'dispute'");
    for (const table of ['workflow_versions', 'workflow_definitions']) {
      await queryRunner.query(`ALTER TABLE public.${table} ENABLE TRIGGER ${table}_no_delete`);
    }
    await queryRunner.query(
      'ALTER TABLE public.workflow_definitions DROP CONSTRAINT workflow_definitions_start_roles_check',
    );
    await queryRunner.query(`ALTER TABLE public.workflow_definitions
      ADD CONSTRAINT workflow_definitions_start_roles_check CHECK (
        cardinality(start_roles) > 0 AND start_roles <@ ARRAY['operator', 'auditor', 'admin']::text[])`);
  }
}
