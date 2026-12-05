import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * DBS-172: the pool must fit under the RDS `max_connections` the app can really use. The numbers
 * come from the repo's own configuration, not from a formula the test defines for itself:
 * the default `DATABASE_POOL_MAX` (validation schema) and, per RDS class, the `max_connections`
 * Terraform knows (`session/db_capacity.tf`: measured for db.t4g.micro 79 and db.t4g.small 181,
 * pinned in the parameter group for the m7g classes), minus 3 superuser-reserved and 2 reserved.
 * The task cap of each class is derived here from those numbers and must match what the
 * validations of `desired_count`, `worker_desired_count` and the autoscaling maxima allow.
 */
const REPO = join(__dirname, '../../..');
const SESSION = join(REPO, 'infra/terraform/envs/dev/session');
const MEASURED_MAX_CONNECTIONS_MICRO = 79;
const SUPERUSER_RESERVED = 3;
const RESERVED = 2;
const MIGRATION_AND_ADMIN = 5; // docs/03 section 13.2

function defaultPoolMax(): number {
  const schema = readFileSync(join(__dirname, 'validation.schema.ts'), 'utf8');
  const match =
    /DATABASE_POOL_MAX: Joi\.number\(\)\.integer\(\)\.min\(1\)\.max\((\d+)\)\.default\((\d+)\)/.exec(
      schema,
    );
  if (!match) throw new Error('DATABASE_POOL_MAX definition not found in validation.schema.ts');
  return Number(match[2]);
}

function tf(file: string): string {
  return readFileSync(join(SESSION, file), 'utf8');
}

/** `{ class: max_connections }` of one HCL map local in db_capacity.tf. */
function connectionMap(name: string): Record<string, number> {
  const block = new RegExp(`${name} = \\{([^}]*)\\}`).exec(tf('db_capacity.tf'));
  if (!block) throw new Error(`${name} not found in session/db_capacity.tf`);
  const map: Record<string, number> = {};
  for (const [, cls, value] of block[1].matchAll(/"(db\.[\w.]+)"\s*=\s*(\d+)/g)) {
    map[cls] = Number(value);
  }
  return map;
}

function maxConnections(): Record<string, number> {
  return {
    ...connectionMap('db_max_connections_default'),
    ...connectionMap('db_max_connections_pinned'),
  };
}

const usable = (max: number) => max - SUPERUSER_RESERVED - RESERVED;
const taskCap = (max: number) => Math.floor((usable(max) - MIGRATION_AND_ADMIN) / defaultPoolMax());

describe('connection pool capacity (DBS-172)', () => {
  it('TC-172-01 Terraform keeps the measured db.t4g.micro limit and its cap of 6 tasks', () => {
    expect(maxConnections()['db.t4g.micro']).toBe(MEASURED_MAX_CONNECTIONS_MICRO);
    expect(usable(MEASURED_MAX_CONNECTIONS_MICRO)).toBe(74);
    expect(taskCap(MEASURED_MAX_CONNECTIONS_MICRO)).toBe(6);
  });

  it('TC-172-06 every RDS class Terraform accepts fits its usable connections at the full task cap', () => {
    const classes = maxConnections();
    expect(Object.keys(classes).sort()).toEqual([
      'db.m7g.large',
      'db.m7g.xlarge',
      'db.t4g.micro',
      'db.t4g.small',
    ]);
    for (const max of Object.values(classes)) {
      const cap = taskCap(max);
      expect(cap * defaultPoolMax() + MIGRATION_AND_ADMIN).toBeLessThanOrEqual(usable(max));
      expect((cap + 1) * defaultPoolMax() + MIGRATION_AND_ADMIN).toBeGreaterThan(usable(max));
    }
    // The cap formula in Terraform is the same one: 10 per task, 5 for migration and admin, 5 reserved.
    expect(tf('db_capacity.tf')).toContain(
      'db_usable_connections = local.db_max_connections[var.db_instance_class] - 5',
    );
    expect(tf('db_capacity.tf')).toContain(
      'db_task_cap           = floor((local.db_usable_connections - 5) / 10)',
    );
  });

  it('TC-172-07 the pinned classes really set max_connections in the parameter group', () => {
    const rds = tf('rds.tf');
    expect(rds).toMatch(/for_each\s*=\s*contains\(keys\(local\.db_max_connections_pinned\)/);
    expect(rds).toContain('name         = "max_connections"');
  });

  it('TC-172-02 a rolling deploy never runs more api tasks than desired_count, so the cap still fits', () => {
    // BL-234: ECS defaults to 200%, where 6 tasks briefly become 12 and 2 x 6 x 10 + 5 = 125 > 74.
    // The api service sets deployment_maximum_percent = 100, so a deploy never exceeds desired_count
    // and the same (api + worker) x pool + 5 bound holds during it. The test reads the real value from
    // Terraform: removing it (back to 200%) makes the doubled figure below overflow and fails the test.
    const service = /resource "aws_ecs_service" "api" \{([\s\S]*?)\n\}/.exec(tf('ecs.tf'));
    if (!service) throw new Error('aws_ecs_service.api not found in session/ecs.tf');
    const maxPercent = /deployment_maximum_percent\s*=\s*(\d+)/.exec(service[1]);
    expect(maxPercent).not.toBeNull();
    const surge = Number(maxPercent?.[1]) / 100; // ECS rounds the task cap down; 100 gives exactly desired
    expect(surge).toBe(1);

    for (const max of Object.values(maxConnections())) {
      const cap = taskCap(max);
      expect(Math.floor(cap * surge) * defaultPoolMax() + MIGRATION_AND_ADMIN).toBeLessThanOrEqual(
        usable(max),
      );
      // The default (200%) would not fit: this is why the cap is needed.
      expect(2 * cap * defaultPoolMax() + MIGRATION_AND_ADMIN).toBeGreaterThan(usable(max));
    }
  });

  it('TC-121-15 the worker counts toward the same limit: every task count is capped by db_task_cap', () => {
    // DBS-121: worker_desired_count has its own cap, and the sum with the api is capped by Terraform.
    const worker = tf('worker.tf');
    const workerMax = /var\.worker_desired_count <= (\d+)/.exec(worker);
    if (!workerMax) throw new Error('worker task cap not found in session/worker.tf');
    // docs/03 section 13.1: 1-4 worker tasks (2 until the fan-in measurement of 2026-11-29)
    expect(Number(workerMax[1])).toBeLessThanOrEqual(4);
    // BL-460: the one worker-graph task (graph_enabled) holds a pool of its own, so it counts too.
    expect(worker).toContain(
      'var.desired_count + var.worker_desired_count + local.worker_graph_count <= local.db_task_cap',
    );
    expect(tf('variables.tf')).toContain('var.desired_count <= local.db_task_cap');
    expect(tf('autoscaling.tf')).toContain('var.api_max_count <= local.db_task_cap');
    expect(tf('autoscaling.tf')).toContain(
      'var.api_max_count + var.worker_max_count + local.worker_graph_count <= local.db_task_cap',
    );
  });

  it('TC-172-03 the Terraform variable states the same limit as the docs', () => {
    expect(tf('variables.tf')).toContain('docs/03 section 13.2');
  });
});
