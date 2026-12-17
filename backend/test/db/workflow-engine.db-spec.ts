import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { putUnderReview } from '../support/account-lock';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { cashOf, PAYER, startWithFiles } from '../support/counter-deposit';
import { checkLedgerInvariants } from '../support/invariants';

const FUNDING = '00000000-0000-4000-8000-000000000001';
const THRESHOLD = 100_000_000n;

type Kind = 'maker' | 'checker';

const PUBLISHED_DEPOSITS = new Set([
  'counter-deposit',
  'counter-deposit-120',
  'counter-deposit-121',
]);
/** What the published forms ask for besides what a case is about. */
const withDefaults = (key: string, input: unknown): unknown => {
  const given = input as Record<string, string>;
  if (PUBLISHED_DEPOSITS.has(key))
    return { ...PAYER, cashCount: cashOf(given.amount ?? ''), ...given };
  if (key === 'create-staff')
    return { fullName: 'Nhân viên', employeeCode: given.email, branch: 'Hà Nội', ...given };
  return given;
};
interface Person {
  token: string;
  id: string;
  email: string;
}

/**
 * The workflow engine through real JWT/HTTP/PostgreSQL (ADR-25): the two planted workflows, the
 * maker-checker path of a large deposit, and what must never happen twice or to the wrong person.
 */
describe('Workflow engine', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (
    role: 'operator' | 'admin' | 'auditor',
    kind: Kind | null,
    register = true,
  ): Promise<Person> => {
    const sub = randomUUID();
    const token = await app.issuer.token(role, { sub });
    // The first authenticated request creates the users row.
    await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
    const id = (
      (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[]
    )[0].id;
    const email = `${role}-${sub.slice(0, 8)}@dbs.local`;
    if (register) {
      await q('INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,$3,$4)', [
        id,
        email,
        role,
        kind,
      ]);
    }
    return { token, id, email };
  };
  const start = (who: Person, key: string, input: unknown, idem: string = randomUUID()) =>
    startWithFiles(
      app.url,
      who.token,
      PUBLISHED_DEPOSITS.has(key) ? ['depositSlip', 'fundsDocument'] : [],
      files =>
        request(app.url)
          .post(`/v1/workflows/${key}/start`)
          .auth(who.token, { type: 'bearer' })
          .set('Idempotency-Key', idem)
          .send({ input: { ...files, ...(withDefaults(key, input) as object) } }),
    );
  const decide = (who: Person, taskId: string, decision: 'approved' | 'rejected', note?: string) =>
    request(app.url)
      .post(`/v1/workflow-tasks/${taskId}/decide`)
      .auth(who.token, { type: 'bearer' })
      .send({ decision, ...(note ? { note } : {}) });
  const get = (who: Person, path: string) =>
    request(app.url).get(path).auth(who.token, { type: 'bearer' });
  const account = async (status: 'ACTIVE' | 'LOCKED' = 'ACTIVE') => {
    const target = await seedDepositTarget(db.runner, status);
    const number = (
      (await q('SELECT account_number FROM accounts WHERE id=$1', [target.accountId])) as {
        account_number: string;
      }[]
    )[0].account_number;
    return { ...target, number };
  };
  const balance = async (id: string) =>
    ((await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [id])) as { b: string }[])[0]
      .b;
  const status = async (instanceId: string) =>
    (
      (await q('SELECT status, error_code AS "errorCode" FROM workflow_instances WHERE id=$1', [
        instanceId,
      ])) as { status: string; errorCode: string | null }[]
    )[0];
  const tasksOf = (instanceId: string) =>
    q('SELECT id, assignee_id AS "assigneeId", status FROM workflow_tasks WHERE instance_id=$1', [
      instanceId,
    ]) as Promise<{ id: string; assigneeId: string; status: string }[]>;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, {
      workflow: true,
      deposit: { perTx: 2_000_000_000n, approvalThreshold: THRESHOLD },
    });
  });
  afterEach(async () => {
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('TC-WF-100 create-staff: an admin makes an operator, and the steps run start, create, ok', async () => {
    const admin = await person('admin', null);
    const res = await start(admin, 'create-staff', {
      email: 'New.Checker@dbs.local',
      role: 'operator',
      kind: 'checker',
    }).expect(202);
    expect(res.body).toEqual({ instanceId: expect.any(String), status: 'COMPLETED' });
    const rows = (await q(
      `SELECT email, role, kind FROM staff_directory WHERE lower(email)='new.checker@dbs.local'`,
    )) as { email: string; role: string; kind: string }[];
    expect(rows).toEqual([{ email: 'new.checker@dbs.local', role: 'operator', kind: 'checker' }]);
    const steps = (await q(
      'SELECT node_id AS "nodeId" FROM workflow_steps WHERE instance_id=$1 ORDER BY id',
      [res.body.instanceId],
    )) as { nodeId: string }[];
    expect(steps.map(s => s.nodeId)).toEqual(['start', 'create', 'ok']);
  });

  it('TC-WF-101 create-staff: an operator cannot start it; the same email twice fails the instance', async () => {
    const maker = await person('operator', 'maker');
    await start(maker, 'create-staff', { email: 'x@dbs.local', role: 'admin' }).expect(403);
    const admin = await person('admin', null);
    const input = { email: 'twice@dbs.local', role: 'auditor' };
    await start(admin, 'create-staff', input).expect(202);
    const second = await start(admin, 'create-staff', {
      ...input,
      email: 'TWICE@dbs.local',
    }).expect(202);
    expect(second.body.status).toBe('FAILED');
    expect(await status(second.body.instanceId)).toEqual({
      status: 'FAILED',
      errorCode: 'STAFF_ALREADY_EXISTS',
    });
  });

  it('TC-WF-102 counter-deposit at exactly the threshold goes straight through, with no task', async () => {
    const maker = await person('operator', 'maker');
    const target = await account();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: THRESHOLD.toString(),
    }).expect(202);
    expect(res.body.status).toBe('COMPLETED');
    expect(await balance(target.accountId)).toBe(THRESHOLD.toString());
    expect(await tasksOf(res.body.instanceId)).toEqual([]);
  });

  it('TC-WF-103 one over the threshold waits for the named checker, who approves and the money moves', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    // The smallest amount over the threshold that notes can make.
    const amount = (THRESHOLD + 1000n).toString();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount,
      approver: checker.id,
    }).expect(202);
    expect(res.body.status).toBe('WAITING');
    expect(await balance(target.accountId)).toBe('0');
    const tasks = await tasksOf(res.body.instanceId);
    expect(tasks).toEqual([{ id: expect.any(String), assigneeId: checker.id, status: 'OPEN' }]);

    const done = await decide(checker, tasks[0].id, 'approved').expect(200);
    expect(done.body).toEqual({ instanceStatus: 'COMPLETED' });
    expect(await balance(target.accountId)).toBe(amount);
    const actor = (await q(`SELECT initiated_by AS actor FROM transfers WHERE to_account_id=$1`, [
      target.accountId,
    ])) as { actor: string }[];
    expect(actor).toEqual([{ actor: checker.id }]);
    expect(await balance(FUNDING)).not.toBe('0');
  });

  it('TC-WF-104 a rejection ends the instance REJECTED and moves no money', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '150000000',
      approver: checker.id,
    }).expect(202);
    const [task] = await tasksOf(res.body.instanceId);
    const done = await decide(checker, task.id, 'rejected', 'Hồ sơ thiếu').expect(200);
    expect(done.body).toEqual({ instanceStatus: 'REJECTED' });
    expect(await balance(target.accountId)).toBe('0');
  });

  it('TC-WF-105 the same Idempotency-Key starts one instance and credits once', async () => {
    const maker = await person('operator', 'maker');
    const target = await account();
    const idem = randomUUID();
    const input = { accountNumber: target.number, amount: '5000000' };
    const [a, b] = await Promise.all([
      start(maker, 'counter-deposit', input, idem),
      start(maker, 'counter-deposit', input, idem),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(a.body.instanceId).toBe(b.body.instanceId);
    expect(await balance(target.accountId)).toBe('5000000');
    const count = (await q(
      'SELECT count(*)::int AS n FROM workflow_instances WHERE started_by=$1 AND idempotency_key=$2',
      [maker.id, idem],
    )) as { n: number }[];
    expect(count[0].n).toBe(1);
  });

  it('TC-WF-106 an Idempotency-Key is required', async () => {
    const maker = await person('operator', 'maker');
    await request(app.url)
      .post('/v1/workflows/counter-deposit/start')
      .auth(maker.token, { type: 'bearer' })
      .send({ input: {} })
      .expect(400);
  });

  it('TC-WF-107 two decisions at once: one 200, one 409, and the money moves once', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '200000000',
      approver: checker.id,
    }).expect(202);
    const [task] = await tasksOf(res.body.instanceId);
    const results = await Promise.all([
      decide(checker, task.id, 'approved'),
      decide(checker, task.id, 'approved'),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(results.find(r => r.status === 409)?.body.errorCode).toBe('TASK_ALREADY_DECIDED');
    expect(await balance(target.accountId)).toBe('200000000');
    await decide(checker, task.id, 'approved').expect(409);
    expect(await balance(target.accountId)).toBe('200000000');
  });

  it('TC-WF-108 only the assignee decides', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const other = await person('operator', 'checker');
    const target = await account();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '120000000',
      approver: checker.id,
    }).expect(202);
    const [task] = await tasksOf(res.body.instanceId);
    const refused = await decide(other, task.id, 'approved').expect(403);
    expect(refused.body.errorCode).toBe('TASK_NOT_ASSIGNEE');
    await decide(maker, task.id, 'approved').expect(403);
    expect(await balance(target.accountId)).toBe('0');
  });

  it('TC-WF-109 the maker cannot name themself, a maker, or nobody as the approver above the threshold', async () => {
    const maker = await person('operator', 'maker');
    const otherMaker = await person('operator', 'maker');
    const target = await account();
    const base = { accountNumber: target.number, amount: '150000000' };
    for (const approver of [maker.id, otherMaker.id, randomUUID(), undefined]) {
      const res = await start(
        maker,
        'counter-deposit',
        approver ? { ...base, approver } : base,
      ).expect(422);
      expect(res.body.errorCode).toBe('WORKFLOW_INPUT_INVALID');
    }
    expect(await balance(target.accountId)).toBe('0');
  });

  it('TC-WF-110 who may start which workflow', async () => {
    const checker = await person('operator', 'checker');
    const unregistered = await person('operator', null, false);
    const target = await account();
    const input = { accountNumber: target.number, amount: '1000' };
    const asChecker = await start(checker, 'counter-deposit', input).expect(403);
    expect(asChecker.body.errorCode).toBe('WORKFLOW_NOT_STARTABLE');
    const asNobody = await start(unregistered, 'counter-deposit', input).expect(403);
    expect(asNobody.body.errorCode).toBe('STAFF_NOT_REGISTERED');
    await start(checker, 'no-such-workflow', input).expect(404);
    const startable = await get(checker, '/v1/workflows/startable').expect(200);
    expect(startable.body).toEqual([]);
    const maker = await person('operator', 'maker');
    const list = await get(maker, '/v1/workflows/startable').expect(200);
    expect((list.body as { key: string }[]).map(w => w.key)).toEqual([
      'fraud-review',
      'counter-deposit',
    ]);
    // The form needs the number, not the placeholder: the server resolves `{{limits.*}}` before it answers.
    const approver = (
      list.body as { fields: { key: string; requiredIf?: { value: string } }[] }[]
    )[1].fields.find(field => field.key === 'approver');
    expect(approver?.requiredIf?.value).toMatch(/^[0-9]+$/);
  });

  it('TC-WF-123 only a maker creates money through counter-deposit, and every refused start is audited', async () => {
    const target = await account();
    const input = { accountNumber: target.number, amount: '1000' };
    const refused = [
      { who: await person('admin', null), code: 'WORKFLOW_NOT_STARTABLE' },
      { who: await person('auditor', null), code: 'FORBIDDEN' },
      { who: await person('operator', 'checker'), code: 'WORKFLOW_NOT_STARTABLE' },
      { who: await person('operator', null, false), code: 'STAFF_NOT_REGISTERED' },
    ];
    for (const { who, code } of refused) {
      const res = await start(who, 'counter-deposit', input).expect(403);
      expect(res.body.errorCode).toBe(code);
      expect(
        await q(
          `SELECT actor_user_id, action, outcome, target_id FROM audit_log
            WHERE correlation_id = $1`,
          [res.headers['x-correlation-id']],
        ),
      ).toEqual([
        {
          actor_user_id: who.id,
          action: 'access.denied',
          outcome: 'DENIED',
          target_id: 'POST /v1/workflows/:key/start',
        },
      ]);
      expect(
        await q('SELECT count(*)::int AS n FROM workflow_instances WHERE started_by = $1', [
          who.id,
        ]),
      ).toEqual([{ n: 0 }]);
    }
    expect(await balance(target.accountId)).toBe('0');
  });

  it('TC-WF-111 an unknown or locked account fails the instance, and HTTP shows it', async () => {
    const maker = await person('operator', 'maker');
    const unknown = await start(maker, 'counter-deposit', {
      accountNumber: '999999999999',
      amount: '1000',
    }).expect(202);
    expect(unknown.body.status).toBe('FAILED');
    const shown = await get(maker, `/v1/workflow-instances/${unknown.body.instanceId}`).expect(200);
    expect(shown.body).toMatchObject({ status: 'FAILED', errorCode: 'ACCOUNT_NOT_FOUND' });
    const locked = await account('LOCKED');
    const res = await start(maker, 'counter-deposit', {
      accountNumber: locked.number,
      amount: '1000',
    }).expect(202);
    expect(await status(res.body.instanceId)).toEqual({
      status: 'FAILED',
      errorCode: 'ACCOUNT_NOT_ACTIVE',
    });
    expect(await balance(locked.accountId)).toBe('0');
  });

  it.each(['0100', '1.5', '1e8', '-1', '0', '', '12 000'])(
    'TC-WF-112 refuses the amount %j before anything is written',
    async amount => {
      const maker = await person('operator', 'maker');
      const target = await account();
      const before = (await q('SELECT count(*)::int AS n FROM workflow_instances')) as {
        n: number;
      }[];
      const res = await start(maker, 'counter-deposit', {
        accountNumber: target.number,
        amount,
      }).expect(422);
      expect(res.body.errorCode).toBe('WORKFLOW_INPUT_INVALID');
      const after = (await q('SELECT count(*)::int AS n FROM workflow_instances')) as {
        n: number;
      }[];
      expect(after[0].n).toBe(before[0].n);
    },
  );

  it('TC-WF-113 a checker sees only their own tasks, with the account holder masked', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const other = await person('operator', 'checker');
    const target = await account();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '300000000',
      approver: checker.id,
      note: 'HS-2291',
    }).expect(202);
    const mine = await get(checker, '/v1/workflow-tasks?status=open').expect(200);
    const items = mine.body as { id: string; instanceId: string }[];
    expect(items.map(t => t.instanceId)).toContain(res.body.instanceId);
    expect(
      ((await get(other, '/v1/workflow-tasks?status=open').expect(200)).body as unknown[]).length,
    ).toBe(0);
    const task = items.find(t => t.instanceId === res.body.instanceId)!;
    const detail = await get(checker, `/v1/workflow-tasks/${task.id}`).expect(200);
    expect(detail.body.account.accountNumber).toBe(target.number);
    expect(detail.body.account.ownerName).not.toContain('Nguyễn Minh Anh');
    expect(JSON.stringify(detail.body)).not.toContain('Nguyễn Minh Anh');
    await get(other, `/v1/workflow-tasks/${task.id}`).expect(404);
  });

  it('TC-WF-114 an instance already waiting finishes on the version it started with', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    const res = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '160000000',
      approver: checker.id,
    }).expect(202);
    // Version 2 is published and version 1 retires; the waiting instance stays pinned to version 1.
    await q(`UPDATE workflow_versions SET status='inactive'
              WHERE definition_id=(SELECT id FROM workflow_definitions WHERE key='counter-deposit')
                AND status='published'`);
    await q(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       SELECT definition_id, version + 1, 'published', jsonb_set(graph, '{nodes,0,label}', '"Nạp tiền bản mới"'), now()
         FROM workflow_versions
        WHERE definition_id=(SELECT id FROM workflow_definitions WHERE key='counter-deposit')
        ORDER BY version DESC LIMIT 1`,
    );
    const [task] = await tasksOf(res.body.instanceId);
    const done = await decide(checker, task.id, 'approved').expect(200);
    expect(done.body).toEqual({ instanceStatus: 'COMPLETED' });
    expect(await balance(target.accountId)).toBe('160000000');
  });

  it('TC-WF-115 /workflow-staff lists checkers without the caller, and /me says who I am', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const list = await get(maker, '/v1/workflow-staff?role=operator&kind=checker').expect(200);
    const ids = (list.body as { userId: string; email: string }[]).map(s => s.userId);
    expect(ids).toContain(checker.id);
    const asChecker = await get(checker, '/v1/workflow-staff?role=operator&kind=checker').expect(
      200,
    );
    expect((asChecker.body as { userId: string }[]).map(s => s.userId)).not.toContain(checker.id);
    expect((await get(maker, '/v1/workflow-staff/me').expect(200)).body).toEqual({
      role: 'operator',
      kind: 'maker',
    });
    await get(maker, '/v1/workflow-staff?role=operator&kind=boss').expect(400);
  });

  it('TC-WF-116 a customer and an auditor reach none of these routes', async () => {
    const customer = await app.issuer.token('customer', { sub: randomUUID() });
    const auditor = await person('auditor', null);
    for (const path of [
      '/v1/workflows/startable',
      '/v1/workflow-tasks?status=open',
      '/v1/workflow-staff/me',
    ]) {
      await request(app.url).get(path).auth(customer, { type: 'bearer' }).expect(403);
      await get(auditor, path).expect(403);
    }
  });

  it('TC-WF-118 an approval above the counter cap ends FAILED with DEPOSIT_LIMIT_EXCEEDED, audited, not a 500', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    const started = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '3000000000',
      approver: checker.id,
    }).expect(202);
    const [task] = await tasksOf(started.body.instanceId);
    const done = await decide(checker, task.id, 'approved').expect(200);
    expect(done.body).toEqual({ instanceStatus: 'FAILED' });
    expect(await status(started.body.instanceId)).toEqual({
      status: 'FAILED',
      errorCode: 'DEPOSIT_LIMIT_EXCEEDED',
    });
    expect(await balance(target.accountId)).toBe('0');
    const denied = (await q(
      "SELECT count(*)::int AS n FROM audit_log WHERE action='deposit' AND outcome='DENIED' AND target_id=$1",
      [target.accountId],
    )) as { n: number }[];
    expect(denied[0].n).toBe(1);
  });

  it('TC-WF-119 the same Idempotency-Key with a different body is refused, not answered with the first instance', async () => {
    const maker = await person('operator', 'maker');
    const first = await account();
    const second = await account();
    const key = randomUUID();
    await start(
      maker,
      'counter-deposit',
      { accountNumber: first.number, amount: '5000000' },
      key,
    ).expect(202);
    const again = await start(
      maker,
      'counter-deposit',
      { accountNumber: second.number, amount: '50000000' },
      key,
    ).expect(422);
    expect(again.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await balance(second.accountId)).toBe('0');
    await start(
      maker,
      'counter-deposit',
      { accountNumber: first.number, amount: '5000000' },
      key,
    ).expect(202);
  });

  it('TC-WF-122 an account locked while the deposit waits: the approval ends FAILED and the refusal is stored', async () => {
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    const started = await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '200000000',
      approver: checker.id,
    }).expect(202);
    expect(started.body.status).toBe('WAITING');
    await putUnderReview(db.runner, target.accountId);
    const [task] = await tasksOf(started.body.instanceId);
    const done = await decide(checker, task.id, 'approved').expect(200);
    expect(done.body).toEqual({ instanceStatus: 'FAILED' });
    expect(await status(started.body.instanceId)).toEqual({
      status: 'FAILED',
      errorCode: 'ACCOUNT_NOT_ACTIVE',
    });
    expect(await balance(target.accountId)).toBe('0');
    expect(
      await q('SELECT status, reject_reason FROM transfers WHERE to_account_id=$1', [
        target.accountId,
      ]),
    ).toEqual([{ status: 'REJECTED', reject_reason: 'ACCOUNT_NOT_ACTIVE' }]);
  });

  /** A workflow of its own with the counter-deposit graph, so a test can change its versions freely. */
  const cloneCounterDeposit = async (key: string) => {
    await q(
      `INSERT INTO workflow_definitions (key, name, start_roles, start_kind)
       SELECT $1, name, start_roles, start_kind FROM workflow_definitions WHERE key='counter-deposit'`,
      [key],
    );
    await q(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       SELECT (SELECT id FROM workflow_definitions WHERE key=$1), 1, 'published', v.graph, now()
         FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE d.key='counter-deposit' AND v.status='published'`,
      [key],
    );
  };
  const retire = (key: string) =>
    q(
      `UPDATE workflow_versions SET status='inactive'
        WHERE definition_id=(SELECT id FROM workflow_definitions WHERE key=$1) AND status='published'`,
      [key],
    );

  it('TC-WF-120 a retry after a new version is published answers with the first instance', async () => {
    await cloneCounterDeposit('counter-deposit-120');
    const maker = await person('operator', 'maker');
    const target = await account();
    const key = randomUUID();
    const input = { accountNumber: target.number, amount: '5000000' };
    const first = await start(maker, 'counter-deposit-120', input, key).expect(202);
    // Version 2 asks for one more field: the first request's form would not pass it today.
    await retire('counter-deposit-120');
    await q(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       SELECT definition_id, 2, 'published',
              jsonb_set(graph, '{nodes,0,config,fields}',
                (graph #> '{nodes,0,config,fields}')
                || '[{"key":"slip","label":"Số phiếu","type":"text","required":true}]'::jsonb),
              now()
         FROM workflow_versions
        WHERE definition_id=(SELECT id FROM workflow_definitions WHERE key='counter-deposit-120')
          AND version=1`,
    );
    const again = await start(maker, 'counter-deposit-120', input, key);
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ instanceId: first.body.instanceId, status: 'COMPLETED' });
    expect(await balance(target.accountId)).toBe('5000000');
    const changed = await start(
      maker,
      'counter-deposit-120',
      { ...input, amount: '6000000' },
      key,
    ).expect(422);
    expect(changed.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await balance(target.accountId)).toBe('5000000');
  });

  it('TC-WF-121 a retry after the workflow is deactivated answers with the first instance', async () => {
    await cloneCounterDeposit('counter-deposit-121');
    const maker = await person('operator', 'maker');
    const target = await account();
    const key = randomUUID();
    const input = { accountNumber: target.number, amount: '5000000' };
    const first = await start(maker, 'counter-deposit-121', input, key).expect(202);
    await retire('counter-deposit-121');
    const again = await start(maker, 'counter-deposit-121', input, key);
    expect(again.status).toBe(202);
    expect(again.body).toEqual({ instanceId: first.body.instanceId, status: 'COMPLETED' });
    expect(await balance(target.accountId)).toBe('5000000');
    const otherWorkflow = await start(maker, 'counter-deposit', input, key).expect(422);
    expect(otherWorkflow.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    const fresh = await start(maker, 'counter-deposit-121', input).expect(404);
    expect(fresh.body.errorCode).toBe('WORKFLOW_NOT_FOUND');
  });

  it('TC-WF-130 a task carries the button labels of its Human node, and null when the node names none', async () => {
    // A published graph never changes, so the labelled one is inserted as it is.
    const [seed] = (await q(
      `SELECT v.graph FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE d.key = 'counter-deposit' AND v.version = 1`,
    )) as { graph: { nodes: { type: string; config: Record<string, unknown> }[] } }[];
    for (const node of seed.graph.nodes) {
      if (node.type === 'human') {
        Object.assign(node.config, { approveLabel: 'Khóa thật', rejectLabel: 'Bỏ khóa' });
      }
    }
    await q(
      `WITH d AS (
         INSERT INTO workflow_definitions (key, name, start_roles, start_kind)
         SELECT 'counter-deposit-130', name, start_roles, start_kind
           FROM workflow_definitions WHERE key = 'counter-deposit' RETURNING id)
       INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       SELECT d.id, 1, 'published', $1::jsonb, now() FROM d`,
      [JSON.stringify(seed.graph)],
    );
    const maker = await person('operator', 'maker');
    const checker = await person('operator', 'checker');
    const target = await account();
    const input = { accountNumber: target.number, amount: '200000000', approver: checker.id };

    const labelled = await start(maker, 'counter-deposit-130', input).expect(202);
    const [first] = await tasksOf(labelled.body.instanceId);
    const withLabels = await get(checker, `/v1/workflow-tasks/${first.id}`).expect(200);
    expect(withLabels.body).toMatchObject({ approveLabel: 'Khóa thật', rejectLabel: 'Bỏ khóa' });

    const plain = await start(maker, 'counter-deposit', input).expect(202);
    const [second] = await tasksOf(plain.body.instanceId);
    const without = await get(checker, `/v1/workflow-tasks/${second.id}`).expect(200);
    expect(without.body).toMatchObject({ approveLabel: null, rejectLabel: null });
  });

  it('TC-WF-117 the audit lines carry the workflow key and the decision, never the input', async () => {
    const maker = await person('operator', 'maker');
    const target = await account();
    await start(maker, 'counter-deposit', {
      accountNumber: target.number,
      amount: '7000',
      note: 'bí mật-123',
    }).expect(202);
    const rows = (await q(
      `SELECT metadata::text AS m FROM audit_log WHERE action='workflow.start' AND actor_user_id=$1`,
      [maker.id],
    )) as { m: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map(r => r.m).join()).not.toMatch(/bí mật|7000|\d{12}/);
  });
});
