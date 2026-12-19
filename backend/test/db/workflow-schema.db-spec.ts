import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { OUT_LABELS_FOR_SEED_CHECK } from './workflow-schema.labels';

/**
 * The workflow tables (ADR-25): what the database itself refuses, whatever the service does.
 * - one published version per workflow, a published graph never changes;
 * - a task is decided once and never assigned to the person who started the instance;
 * - the staff directory is append-only and an operator always has a kind;
 * - nothing is deleted and `down` refuses once there is evidence.
 */
describe('Workflow engine schema', () => {
  let db: TempDatabase;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const PASSWORD = 'wf_schema_only';

  const user = async (): Promise<string> => {
    const rows = (await q('INSERT INTO users (cognito_sub) VALUES ($1) RETURNING id', [
      randomUUID(),
    ])) as { id: string }[];
    return rows[0].id;
  };
  const definition = async (key = `wf-${randomUUID().slice(0, 8)}`): Promise<string> =>
    (
      (await q(
        `INSERT INTO workflow_definitions (key, name, description, start_roles)
         VALUES ($1, 'Test', '', ARRAY['operator']) RETURNING id`,
        [key],
      )) as { id: string }[]
    )[0].id;
  const instance = async (startedBy: string): Promise<string> => {
    const versionId = (
      (await q(
        `SELECT v.id FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
         WHERE d.key = 'counter-deposit' AND v.status = 'published'`,
      )) as { id: string }[]
    )[0].id;
    return (
      (await q(
        `INSERT INTO workflow_instances (version_id, started_by, status, input, context, idempotency_key)
         VALUES ($1, $2, 'WAITING', '{}', '{}', $3) RETURNING id`,
        [versionId, startedBy, randomUUID()],
      )) as { id: string }[]
    )[0].id;
  };
  const task = (instanceId: string, assignee: string) =>
    q(
      `INSERT INTO workflow_tasks (instance_id, node_id, assignee_id, status)
       VALUES ($1, 'approve', $2, 'OPEN') RETURNING id`,
      [instanceId, assignee],
    );

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('TC-WF-01 plants the workflows, each with one published version', async () => {
    const rows = (await q(
      `SELECT d.key, d.start_roles AS "startRoles", d.start_kind AS "startKind", v.version, v.status
       FROM workflow_definitions d JOIN workflow_versions v ON v.definition_id = d.id
       WHERE v.status = 'published' ORDER BY d.key`,
    )) as {
      key: string;
      startRoles: string[];
      startKind: string | null;
      version: number;
      status: string;
    }[];
    expect(rows).toEqual([
      {
        key: 'counter-deposit',
        startRoles: ['operator'],
        startKind: 'maker',
        version: 5,
        status: 'published',
      },
      {
        key: 'create-staff',
        startRoles: ['admin'],
        startKind: null,
        version: 2,
        status: 'published',
      },
      {
        key: 'dispute',
        startRoles: ['customer'],
        startKind: null,
        version: 2,
        status: 'published',
      },
      {
        key: 'fraud-review',
        startRoles: ['operator'],
        startKind: 'maker',
        version: 3,
        status: 'published',
      },
    ]);
  });

  it('TC-WF-02 every planted graph has one start, an end, and every outgoing edge of its node type', async () => {
    const rows = (await q(
      `SELECT d.key, v.graph FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE v.status = 'published'`,
    )) as {
      key: string;
      graph: {
        nodes: { id: string; type: string }[];
        edges: { from: string; to: string; label: string }[];
      };
    }[];
    expect(rows).toHaveLength(4);
    for (const { graph } of rows) {
      expect(graph.nodes.filter(n => n.type === 'start')).toHaveLength(1);
      expect(graph.nodes.some(n => n.type === 'end')).toBe(true);
      for (const node of graph.nodes) {
        const labels = graph.edges
          .filter(e => e.from === node.id)
          .map(e => e.label)
          .sort();
        expect(labels).toEqual([...OUT_LABELS_FOR_SEED_CHECK[node.type]].sort());
      }
    }
  });

  it('TC-WF-03 refuses a second published version of the same workflow', async () => {
    const id = await definition();
    await q(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at) VALUES ($1, 1, 'published', '{}', now())`,
      [id],
    );
    await expect(
      q(
        `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at) VALUES ($1, 2, 'published', '{}', now())`,
        [id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('TC-WF-04 changes the graph of a draft but never of a published version', async () => {
    const id = await definition();
    const draft = (
      (await q(
        `INSERT INTO workflow_versions (definition_id, version, status, graph) VALUES ($1, 1, 'draft', '{}') RETURNING id`,
        [id],
      )) as { id: string }[]
    )[0].id;
    await q(`UPDATE workflow_versions SET graph = '{"nodes":[]}' WHERE id = $1`, [draft]);
    await q(
      `UPDATE workflow_versions SET status = 'published', published_at = now() WHERE id = $1`,
      [draft],
    );
    await expect(
      q(`UPDATE workflow_versions SET graph = '{}' WHERE id = $1`, [draft]),
    ).rejects.toThrow(/published|draft/i);
    await expect(
      q(`UPDATE workflow_versions SET status = 'draft' WHERE id = $1`, [draft]),
    ).rejects.toThrow();
    await q(`UPDATE workflow_versions SET status = 'inactive' WHERE id = $1`, [draft]);
  });

  it('TC-WF-05 never assigns a task to the person who started the instance', async () => {
    const starter = await user();
    const other = await user();
    const inst = await instance(starter);
    await expect(task(inst, starter)).rejects.toThrow(/started/i);
    await task(inst, other);
  });

  it('TC-WF-06 decides a task once', async () => {
    const starter = await user();
    const other = await user();
    const inst = await instance(starter);
    const id = ((await task(inst, other)) as { id: string }[])[0].id;
    await expect(
      q(`UPDATE workflow_tasks SET status = 'DONE' WHERE id = $1`, [id]),
    ).rejects.toMatchObject({ code: '23514' });
    await q(
      `UPDATE workflow_tasks SET status = 'DONE', decision = 'approved', decided_at = now() WHERE id = $1`,
      [id],
    );
    await expect(
      q(`UPDATE workflow_tasks SET decision = 'rejected' WHERE id = $1`, [id]),
    ).rejects.toThrow(/once/i);
  });

  it('TC-WF-07 gives every operator a kind and nobody else one', async () => {
    const u = await user();
    const insert = (role: string, kind: string | null, email: string) =>
      q(`INSERT INTO staff_directory (user_id, email, role, kind) VALUES ($1, $2, $3, $4)`, [
        u,
        email,
        role,
        kind,
      ]);
    await expect(insert('operator', null, 'a@dbs.local')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('admin', 'maker', 'b@dbs.local')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('operator', 'boss', 'c@dbs.local')).rejects.toMatchObject({
      code: '23514',
    });
    await insert('operator', 'checker', 'Mixed.Case@dbs.local');
    const v = await user();
    await expect(
      q(
        `INSERT INTO staff_directory (user_id, email, role, kind) VALUES ($1, 'mixed.case@DBS.local', 'admin', NULL)`,
        [v],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('TC-WF-08 lets dbs_api append the staff directory but never change or delete anything', async () => {
    await q(`ALTER ROLE dbs_api LOGIN PASSWORD '${PASSWORD}'`);
    const url = new URL(db.url);
    url.username = 'dbs_api';
    url.password = PASSWORD;
    const api = await new DataSource({ type: 'postgres', url: url.toString() }).initialize();
    try {
      const can = async (table: string, privilege: string) => {
        const rows = await api.query<{ ok: boolean }[]>(
          'SELECT has_table_privilege(current_user,$1,$2) AS ok',
          [table, privilege],
        );
        return rows[0].ok;
      };
      expect(await can('staff_directory', 'INSERT')).toBe(true);
      expect(await can('staff_directory', 'UPDATE')).toBe(false);
      for (const table of [
        'workflow_definitions',
        'workflow_versions',
        'workflow_instances',
        'workflow_tasks',
        'workflow_steps',
        'staff_directory',
      ]) {
        expect(await can(table, 'DELETE')).toBe(false);
        expect(await can(table, 'TRUNCATE')).toBe(false);
      }
      expect(await can('workflow_steps', 'UPDATE')).toBe(false);
    } finally {
      await api.destroy();
    }
  });

  it('TC-WF-09 deletes nothing, not even as the owner', async () => {
    await expect(q('DELETE FROM workflow_definitions')).rejects.toThrow();
    await expect(q('TRUNCATE workflow_steps')).rejects.toThrow();
  });

  it('TC-WF-10 down refuses once an instance exists and reverts cleanly on an empty database', async () => {
    const fresh = await createTempDatabase();
    /** Reverts migrations, newest first, up to and including the named one. */
    const undoThrough = async (name: string) => {
      for (;;) {
        const [last] = (await fresh.runner.query(
          'SELECT name FROM migrations ORDER BY id DESC LIMIT 1',
        )) as { name: string }[];
        await migrate(fresh.url, 'undoLast');
        if (last.name === name) return;
      }
    };
    const FRAUD = 'AddFraudReviewLock1795000051000';
    const run = (key: string, idem: string, starter: string) =>
      fresh.runner.query(
        `INSERT INTO workflow_instances (version_id, started_by, status, input, context, idempotency_key, finished_at)
         SELECT v.id, $1, 'COMPLETED', '{}', '{}', $3, now()
           FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
          WHERE d.key = $2 AND v.version = 1`,
        [starter, key, idem],
      );
    try {
      await migrate(fresh.url);
      await undoThrough(FRAUD);
      expect(
        await fresh.runner.query(`SELECT 1 FROM workflow_definitions WHERE key = 'fraud-review'`),
      ).toEqual([]);
      await migrate(fresh.url, 'undoLast');
      const gone = (await fresh.runner.query(
        `SELECT to_regclass('public.workflow_instances') AS t`,
      )) as { t: string | null }[];
      expect(gone[0].t).toBeNull();
      await migrate(fresh.url);
      const starter = (
        (await fresh.runner.query(`INSERT INTO users (cognito_sub) VALUES ($1) RETURNING id`, [
          randomUUID(),
        ])) as { id: string }[]
      )[0].id;
      await run('counter-deposit', 'k', starter);
      await undoThrough(FRAUD);
      await expect(migrate(fresh.url, 'undoLast')).rejects.toThrow(/evidence/i);
      await migrate(fresh.url);
      await run('fraud-review', 'k2', starter);
      await expect(undoThrough(FRAUD)).rejects.toThrow(/fraud review lock/);
    } finally {
      await fresh.drop();
    }
  });

  it('TC-WF-11 dbs_readonly reads the run and task skeleton but not the typed values or free-text notes', async () => {
    const can = async (table: string, column: string) =>
      (
        (await q('SELECT has_column_privilege($1,$2,$3,$4) AS ok', [
          'dbs_readonly',
          `public.${table}`,
          column,
          'SELECT',
        ])) as { ok: boolean }[]
      )[0].ok;
    for (const [table, column] of [
      ['workflow_instances', 'status'],
      ['workflow_instances', 'error_code'],
      ['workflow_tasks', 'decision'],
      ['workflow_steps', 'outcome'],
      ['workflow_versions', 'graph'],
    ]) {
      expect([table, column, await can(table, column)]).toEqual([table, column, true]);
    }
    for (const [table, column] of [
      ['workflow_instances', 'input'],
      ['workflow_instances', 'context'],
      ['workflow_tasks', 'note'],
    ]) {
      expect([table, column, await can(table, column)]).toEqual([table, column, false]);
    }
    expect(
      (
        (await q(
          `SELECT has_table_privilege('dbs_readonly','public.staff_directory','SELECT') AS ok`,
        )) as {
          ok: boolean;
        }[]
      )[0].ok,
    ).toBe(false);
  });
});
