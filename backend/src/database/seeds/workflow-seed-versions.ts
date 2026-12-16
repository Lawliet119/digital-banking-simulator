import type { QueryRunner } from 'typeorm';
import type { SeedGraph } from './workflow-seed.graphs';

/**
 * Publishes a planted graph as the next version of a workflow, whatever its number is by now (an admin
 * may have published versions of their own), and retires the version that was published.
 */
export async function publishSeedVersion(
  queryRunner: QueryRunner,
  key: string,
  graph: SeedGraph,
): Promise<void> {
  await queryRunner.query(
    `UPDATE public.workflow_versions SET status = 'inactive'
      WHERE status = 'published'
        AND definition_id = (SELECT id FROM public.workflow_definitions WHERE key = $1)`,
    [key],
  );
  await queryRunner.query(
    `INSERT INTO public.workflow_versions (definition_id, version, status, graph, published_at)
     SELECT d.id,
            1 + coalesce((SELECT max(version) FROM public.workflow_versions WHERE definition_id = d.id), 0),
            'published', $2::jsonb, clock_timestamp()
       FROM public.workflow_definitions d WHERE d.key = $1`,
    [key, JSON.stringify(graph)],
  );
}

/**
 * The reverse: removes the planted version and publishes the newest remaining one. Refused once a run
 * is pinned to it, because that run could no longer be read.
 */
export async function unpublishSeedVersion(
  queryRunner: QueryRunner,
  key: string,
  graph: SeedGraph,
): Promise<void> {
  const found = (await queryRunner.query(
    `SELECT v.id, (SELECT count(*) FROM public.workflow_instances i WHERE i.version_id = v.id)::int AS runs
       FROM public.workflow_versions v JOIN public.workflow_definitions d ON d.id = v.definition_id
      WHERE d.key = $1 AND v.graph = $2::jsonb
      ORDER BY v.version DESC LIMIT 1`,
    [key, JSON.stringify(graph)],
  )) as { id: string; runs: number }[];
  const version = found[0];
  if (!version) return;
  if (version.runs > 0) {
    throw Object.assign(
      new Error(`Refusing to remove a version of ${key}: ${version.runs} runs are pinned to it`),
      { code: '55000' },
    );
  }
  await queryRunner.query(
    'ALTER TABLE public.workflow_versions DISABLE TRIGGER workflow_versions_no_delete',
  );
  await queryRunner.query('DELETE FROM public.workflow_versions WHERE id = $1', [version.id]);
  await queryRunner.query(
    'ALTER TABLE public.workflow_versions ENABLE TRIGGER workflow_versions_no_delete',
  );
  // Going back from inactive to published is what the freeze trigger refuses: only a revert does it.
  await queryRunner.query(
    'ALTER TABLE public.workflow_versions DISABLE TRIGGER workflow_versions_freeze',
  );
  await queryRunner.query(
    `UPDATE public.workflow_versions SET status = 'published'
      WHERE id = (SELECT v.id FROM public.workflow_versions v
                    JOIN public.workflow_definitions d ON d.id = v.definition_id
                   WHERE d.key = $1 AND v.published_at IS NOT NULL
                   ORDER BY v.published_at DESC LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM public.workflow_versions v
                          JOIN public.workflow_definitions d ON d.id = v.definition_id
                         WHERE d.key = $1 AND v.status = 'published')`,
    [key],
  );
  await queryRunner.query(
    'ALTER TABLE public.workflow_versions ENABLE TRIGGER workflow_versions_freeze',
  );
}
