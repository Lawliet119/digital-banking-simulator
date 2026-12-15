/**
 * Process role of this instance. The same image is deployed as two ECS services:
 *  - `api`    → serves HTTP only; runs NO background consumers or schedulers.
 *  - `worker` → runs outbox relay, risk scoring, notification only; binds NO HTTP port.
 *  - `both`   → does everything in one process. Default; use for local dev and tests.
 *
 * Producers (writing an outbox row, publishing a message) happen inside a request, so they
 * work in every role. Only consumers and schedulers are gated by `runsWorkers`.
 *
 * Controlled by the `APP_ROLE` env var. The Joi schema validates it at boot; this module
 * additionally throws on an invalid value so a typo can never silently become `both`.
 */
export enum AppRole {
  Api = 'api',
  Worker = 'worker',
  Both = 'both',
}

const VALID_ROLES: readonly string[] = Object.values(AppRole);

export function parseAppRole(raw: string | undefined): AppRole {
  const value = (raw ?? AppRole.Both).trim().toLowerCase();
  if (!VALID_ROLES.includes(value)) {
    throw new Error(`Invalid APP_ROLE "${raw}" — expected one of: ${VALID_ROLES.join(', ')}`);
  }
  return value as AppRole;
}

export function getAppRole(env: NodeJS.ProcessEnv = process.env): AppRole {
  return parseAppRole(env.APP_ROLE);
}

/** True when this process should serve HTTP (`api` or `both`). */
export function runsHttp(role: AppRole = getAppRole()): boolean {
  return role === AppRole.Api || role === AppRole.Both;
}

/** True when this process should run consumers and schedulers (`worker` or `both`). */
export function runsWorkers(role: AppRole = getAppRole()): boolean {
  return role === AppRole.Worker || role === AppRole.Both;
}

/**
 * The jobs a worker process can run (BL-460). `core` is everything on the money path and its consumers (outbox
 * relay, risk scoring, notifications, ledger jobs); `graph` is the Neo4j half (graph-sync and the re-scoring at the
 * 24 h and 168 h marks). One image, two ECS services: `worker` runs `core` and scales out, `worker-graph` runs
 * `graph` next to its own Neo4j, as one task, because every task has its own graph.
 *
 * `WORKER_JOBS` is a comma list; unset runs all of them, which is what local development and the tests want.
 */
export type WorkerJob = 'core' | 'graph';

const WORKER_JOBS: readonly WorkerJob[] = ['core', 'graph'];

export function parseWorkerJobs(raw: string | undefined): ReadonlySet<WorkerJob> {
  if (raw === undefined || raw.trim() === '') return new Set(WORKER_JOBS);
  const jobs = raw
    .split(',')
    .map(job => job.trim().toLowerCase())
    .filter(job => job !== '');
  const unknown = jobs.filter(job => !(WORKER_JOBS as readonly string[]).includes(job));
  if (unknown.length > 0 || jobs.length === 0) {
    throw new Error(
      `Invalid WORKER_JOBS "${raw}" — expected a comma list of: ${WORKER_JOBS.join(', ')}`,
    );
  }
  return new Set(jobs as WorkerJob[]);
}

/**
 * True when this process runs the consumers and schedulers of `job`: it is a `worker` (or `both`) AND `WORKER_JOBS`
 * names the job. Use this instead of `runsWorkers()` in anything that starts a loop.
 */
export function runsJob(
  job: WorkerJob,
  role: AppRole = getAppRole(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return runsWorkers(role) && parseWorkerJobs(env.WORKER_JOBS).has(job);
}
