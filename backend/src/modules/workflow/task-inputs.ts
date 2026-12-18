import { Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { startFields, formFields } from './graph/form-fields';
import type { StartField, WorkflowGraph } from './graph/graph.types';
import { InstanceSecrets, splitSecrets } from './instance-secrets';

type Values = Record<string, string>;

/** Whether any step of a graph fills a field: a run of a graph without one has nothing stored here. */
const filledAlong = (graph: WorkflowGraph): boolean =>
  startFields(graph).length < formFields(graph).length;

/** The values filled while the steps of a run were done (ADR-25): one row per task, never changed. */
@Injectable()
export class TaskInputs {
  constructor(private readonly secrets: InstanceSecrets) {}

  async save(
    manager: EntityManager,
    task: { id: string; instanceId: string },
    fields: StartField[],
    input: Values,
  ): Promise<void> {
    if (Object.keys(input).length === 0) return;
    const { stored, secrets } = splitSecrets(fields, input);
    const sealed =
      Object.keys(secrets).length > 0 ? await this.secrets.seal(task.id, secrets) : undefined;
    await manager.query(
      `INSERT INTO workflow_task_inputs (task_id, instance_id, input, dek, data)
       VALUES ($1, $2, $3::jsonb, $4, $5)`,
      [task.id, task.instanceId, JSON.stringify(stored), sealed?.dek ?? null, sealed?.data ?? null],
    );
  }

  /** Every value filled so far, a citizen id masked. A field is filled by one step, so nothing collides. */
  async values(manager: EntityManager, instanceId: string, graph: WorkflowGraph): Promise<Values> {
    if (!filledAlong(graph)) return {};
    const rows = await manager.query<{ input: Values }[]>(
      `SELECT input FROM workflow_task_inputs WHERE instance_id = $1`,
      [instanceId],
    );
    return Object.assign({}, ...rows.map(row => row.input)) as Values;
  }

  /** The sealed values of the steps in full, for the checker who has to decide. */
  async reveal(manager: EntityManager, instanceId: string, graph: WorkflowGraph): Promise<Values> {
    if (!filledAlong(graph)) return {};
    const rows = await manager.query<{ taskId: string; dek: Buffer; data: Buffer }[]>(
      `SELECT task_id AS "taskId", dek, data FROM workflow_task_inputs
        WHERE instance_id = $1 AND data IS NOT NULL`,
      [instanceId],
    );
    const out: Values = {};
    for (const row of rows) Object.assign(out, await this.secrets.unseal(row.taskId, row));
    return out;
  }
}
