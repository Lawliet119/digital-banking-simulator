import { randomUUID } from 'node:crypto';
import request from 'supertest';
import type { QueryRunner } from 'typeorm';
import { registerMaker } from './counter-deposit';

type Runner = Pick<QueryRunner, 'query'>;

/**
 * Puts a fixture account into a lock state without going through the `fraud-review` workflow, for suites
 * that only need the state. `putUnderReview` and `lockForever` take the transitions the database allows;
 * `lockLegacy` and `releaseForTest` make states it refuses, so they switch triggers off for one statement
 * (the test database user is a superuser).
 */
export async function putUnderReview(runner: Runner, accountId: string): Promise<void> {
  await runner.query(
    `UPDATE accounts SET status = 'LOCKED', lock_reason = 'UNDER_REVIEW' WHERE id = $1`,
    [accountId],
  );
}

export async function lockForever(runner: Runner, accountId: string): Promise<void> {
  await putUnderReview(runner, accountId);
  await runner.query(`UPDATE accounts SET lock_reason = 'CONFIRMED_FRAUD' WHERE id = $1`, [
    accountId,
  ]);
}

/** A lock as it stood before ADR-26: any reason, or none at all. */
export async function lockLegacy(
  runner: Runner,
  accountId: string,
  reason: string | null,
): Promise<void> {
  await withoutTriggers(
    runner,
    `UPDATE accounts SET status = 'LOCKED', lock_reason = $2, review_instance_id = NULL,
            updated_at = clock_timestamp()
      WHERE id = $1`,
    [accountId, reason],
  );
}

export async function releaseForTest(runner: Runner, accountId: string): Promise<void> {
  await withoutTriggers(
    runner,
    `UPDATE accounts SET status = 'ACTIVE', lock_reason = NULL, review_instance_id = NULL WHERE id = $1`,
    [accountId],
  );
}

async function withoutTriggers(runner: Runner, sql: string, args: unknown[]): Promise<void> {
  await runner.query('BEGIN');
  try {
    await runner.query('SET LOCAL session_replication_role = replica');
    await runner.query(sql, args);
    await runner.query('COMMIT');
  } catch (error) {
    await runner.query('ROLLBACK');
    throw error;
  }
}

type Query = (sql: string, args?: unknown[]) => Promise<unknown>;
interface ReviewApp {
  url: string;
  issuer: { token(role: 'operator', options: { sub: string }): Promise<string> };
}
type Headers = Record<string, string>;

/**
 * Locks and releases an account the way the product does: a maker starts `fraud-review`, the checker named
 * at the start decides. The app must be started with `workflow: true`. Staff are registered once per app.
 */
export function fraudReview(app: () => ReviewApp, query: Query) {
  const staff = new WeakMap<
    ReviewApp,
    Promise<{ maker: string; checker: string; checkerId: string }>
  >();
  const register = async (target: ReviewApp) => {
    const makerSub = randomUUID();
    const checkerSub = randomUUID();
    await registerMaker(query, makerSub);
    await query('INSERT INTO users (cognito_sub) VALUES ($1)', [checkerSub]);
    const [{ id }] = (await query('SELECT id FROM users WHERE cognito_sub = $1', [checkerSub])) as {
      id: string;
    }[];
    await query(
      `INSERT INTO staff_directory (user_id, email, role, kind) VALUES ($1, $2, 'operator', 'checker')`,
      [id, `${checkerSub}@dbs.local`],
    );
    return {
      maker: await target.issuer.token('operator', { sub: makerSub }),
      checker: await target.issuer.token('operator', { sub: checkerSub }),
      checkerId: id,
    };
  };
  const people = () => {
    const target = app();
    let found = staff.get(target);
    if (!found) staff.set(target, (found = register(target)));
    return found;
  };
  const start = async (accountId: string, headers: Headers = {}): Promise<request.Response> => {
    const { maker, checkerId } = await people();
    const [row] = (await query('SELECT account_number AS n FROM accounts WHERE id = $1', [
      accountId,
    ])) as { n: string }[];
    return request(app().url)
      .post('/v1/workflows/fraud-review/start')
      .auth(maker, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .set(headers)
      .send({ input: { accountNumber: row.n, checker: checkerId, reason: 'other' } });
  };
  const decide = async (
    accountId: string,
    decision: 'approved' | 'rejected',
    headers: Headers = {},
  ): Promise<request.Response> => {
    const { checker } = await people();
    const [task] = (await query(
      `SELECT t.id FROM workflow_tasks t JOIN accounts a ON a.review_instance_id = t.instance_id
        WHERE a.id = $1`,
      [accountId],
    )) as { id: string }[];
    if (!task) throw new Error(`Account ${accountId} is not held by a fraud-review run`);
    return request(app().url)
      .post(`/v1/workflow-tasks/${task.id}/decide`)
      .auth(checker, { type: 'bearer' })
      .set(headers)
      .send({ decision, note: 'Đã kiểm tra' });
  };
  const expectStatus = (response: request.Response, status: number): request.Response => {
    if (response.status !== status)
      throw new Error(`Expected ${status}, got ${response.status}: ${response.text}`);
    return response;
  };
  return {
    /** The raw response of the start, for suites that assert a failure. */
    start,
    /** The raw response of the decision "Bỏ khóa". */
    reject: (accountId: string, headers?: Headers) => decide(accountId, 'rejected', headers),
    lock: async (accountId: string, headers?: Headers) =>
      expectStatus(await start(accountId, headers), 202),
    release: async (accountId: string, headers?: Headers) =>
      expectStatus(await decide(accountId, 'rejected', headers), 200),
    confirm: async (accountId: string, headers?: Headers) =>
      expectStatus(await decide(accountId, 'approved', headers), 200),
  };
}
