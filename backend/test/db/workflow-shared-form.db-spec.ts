import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { uploadPdf } from '../support/counter-deposit';
import { checkLedgerInvariants } from '../support/invariants';

const THRESHOLD = 100_000_000n;
const CITIZEN = '079203004567';

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
  email: string;
}
type Input = Record<string, string>;

const edge = (from: string, label: string, to: string) => ({
  id: `${from}:${label}`,
  from,
  to,
  label,
});
const node = (id: string, type: string, config: Record<string, unknown>) => ({
  id,
  type,
  label: id,
  position: { x: 0, y: 0 },
  config,
});
const human = (assignee: string, fills: string[] = []) => ({
  title: 'Bước',
  assignee,
  requireNote: false,
  ...(fills.length > 0 ? { fills } : {}),
});
const field = (key: string, type: string, extra: Record<string, unknown> = {}) => ({
  key,
  label: key,
  type,
  required: true,
  ...extra,
});
const staffField = (key: string, kind: Kind) =>
  field(key, 'staff', { staffFilter: { role: 'operator', kind } });
const ENDS = [
  node('ok', 'end', { result: 'completed' }),
  node('no', 'end', { result: 'rejected' }),
];
const ERR = node('err', 'end', { result: 'failed' });
/** A chain of Human steps, each rejection ending the run. */
const chain = (ids: string[]) => [
  edge('start', 'next', ids[0]),
  ...ids.flatMap((id, i) => [edge(id, 'approved', ids[i + 1] ?? 'ok'), edge(id, 'rejected', 'no')]),
];

const DOC_GRAPH = {
  nodes: [
    node('start', 'start', {
      fields: [
        field('accountNumber', 'account_number'),
        field('amount', 'money'),
        field('slipNote', 'text'),
        field('idNumber', 'id_number'),
        field('slip', 'file'),
        field('extra', 'text', { required: false }),
      ],
    }),
    node('fill', 'human', human('auto:maker', ['slipNote', 'idNumber', 'slip', 'extra'])),
    node('approve', 'human', human('auto:checker')),
    ...ENDS,
  ],
  edges: chain(['fill', 'approve']),
};

const TWICE_GRAPH = {
  nodes: [
    node('start', 'start', {
      fields: [field('first', 'text'), field('second', 'text')],
    }),
    node('fill_1', 'human', human('auto:maker', ['first'])),
    node('check_1', 'human', human('auto:checker')),
    node('fill_2', 'human', human('auto:maker', ['second'])),
    node('check_2', 'human', human('auto:checker')),
    ...ENDS,
  ],
  edges: chain(['fill_1', 'check_1', 'fill_2', 'check_2']),
};

const PICK_GRAPH = {
  nodes: [
    node('start', 'start', {
      fields: [staffField('clerk', 'maker'), staffField('approver', 'checker')],
    }),
    node('fill', 'human', human('clerk', ['approver'])),
    node('approve', 'human', human('approver')),
    ...ENDS,
  ],
  edges: chain(['fill', 'approve']),
};

const PAY_PARAMS = { accountNumber: '{{accountNumber}}', amount: '{{amount}}' };
const PAY_GRAPH = {
  nodes: [
    node('start', 'start', {
      fields: [
        field('accountNumber', 'account_number'),
        field('amount', 'money'),
        field('memo', 'text'),
      ],
    }),
    node('fill', 'human', human('auto:maker', ['memo'])),
    node('pay', 'api', { action: 'deposit', params: PAY_PARAMS }),
    ...ENDS,
    ERR,
  ],
  edges: [
    edge('start', 'next', 'fill'),
    edge('fill', 'approved', 'pay'),
    edge('fill', 'rejected', 'no'),
    edge('pay', 'success', 'ok'),
    edge('pay', 'failure', 'err'),
  ],
};

/** A maker's "yes" or "no" is tried as a lock decision, then a checker really decides. */
const ACCOUNT = { accountNumber: '{{accountNumber}}' };
const LOCK_GRAPH = {
  nodes: [
    node('start', 'start', {
      fields: [field('accountNumber', 'account_number'), field('memo', 'text')],
    }),
    node('lock', 'api', { action: 'review_lock', params: ACCOUNT }),
    node('fill', 'human', human('auto:maker', ['memo'])),
    node('confirm_maker', 'api', { action: 'confirm_lock', params: ACCOUNT }),
    node('release_maker', 'api', { action: 'release_lock', params: ACCOUNT }),
    node('decide', 'human', human('auto:checker')),
    node('confirm', 'api', { action: 'confirm_lock', params: ACCOUNT }),
    node('release', 'api', { action: 'release_lock', params: ACCOUNT }),
    ...ENDS,
    ERR,
  ],
  edges: [
    edge('start', 'next', 'lock'),
    edge('lock', 'success', 'fill'),
    edge('lock', 'failure', 'err'),
    edge('fill', 'approved', 'confirm_maker'),
    edge('fill', 'rejected', 'release_maker'),
    edge('confirm_maker', 'success', 'ok'),
    edge('confirm_maker', 'failure', 'decide'),
    edge('release_maker', 'success', 'ok'),
    edge('release_maker', 'failure', 'decide'),
    edge('decide', 'approved', 'confirm'),
    edge('decide', 'rejected', 'release'),
    edge('confirm', 'success', 'ok'),
    edge('confirm', 'failure', 'err'),
    edge('release', 'success', 'no'),
    edge('release', 'failure', 'err'),
  ],
};

/**
 * One form filled along the way (ADR-25): a step names the fields filled while it is done, a maker's step
 * is never an approval, and the system can pick who does a step.
 */
describe('Workflow shared form', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let starter: Person;
  const people = new Map<string, Person>();
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (kind: Kind, name: string = kind): Promise<Person> => {
    const sub = randomUUID();
    const token = await app.issuer.token('operator', { sub });
    await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
    const [{ id }] = (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as {
      id: string;
    }[];
    const email = `${name}-${sub.slice(0, 8)}@dbs.local`;
    await q(`INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,'operator',$3)`, [
      id,
      email,
      kind,
    ]);
    const made = { token, id, email };
    people.set(id, made);
    return made;
  };
  const plant = async (key: string, graph: unknown): Promise<void> => {
    const [{ id }] = (await q(
      `INSERT INTO workflow_definitions (key, name, start_roles, start_kind)
       VALUES ($1, $1, ARRAY['operator'], 'maker') RETURNING id`,
      [key],
    )) as { id: string }[];
    await q(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       VALUES ($1, 1, 'published', $2::jsonb, clock_timestamp())`,
      [id, JSON.stringify(graph)],
    );
  };
  const start = (key: string, input: Input, who: Person = starter) =>
    request(app.url)
      .post(`/v1/workflows/${key}/start`)
      .auth(who.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ input });
  const started = async (key: string, input: Input): Promise<string> =>
    ((await start(key, input).expect(202)).body as { instanceId: string }).instanceId;
  const decide = (who: Person, taskId: string, decision: 'approved' | 'rejected', input?: Input) =>
    request(app.url)
      .post(`/v1/workflow-tasks/${taskId}/decide`)
      .auth(who.token, { type: 'bearer' })
      .send({ decision, ...(input ? { input } : {}) });
  const get = (who: Person, path: string) =>
    request(app.url).get(path).auth(who.token, { type: 'bearer' });
  /** The open task of a run, with whoever holds it. */
  const openTask = async (instanceId: string) => {
    const [row] = (await q(
      `SELECT id, node_id AS "nodeId", assignee_id AS "assigneeId" FROM workflow_tasks
        WHERE instance_id=$1 AND status='OPEN'`,
      [instanceId],
    )) as { id: string; nodeId: string; assigneeId: string }[];
    return { ...row, holder: people.get(row.assigneeId) as Person };
  };
  const account = async () => {
    const target = await seedDepositTarget(db.runner);
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      target.accountId,
    ])) as { n: string }[];
    return { ...target, number: n };
  };
  const instance = async (id: string) =>
    (
      (await q(
        'SELECT status, error_code AS "errorCode", input FROM workflow_instances WHERE id=$1',
        [id],
      )) as { status: string; errorCode: string | null; input: Input }[]
    )[0];
  const steps = async (id: string) =>
    (
      (await q(
        'SELECT node_id AS n, outcome, error_code AS e FROM workflow_steps WHERE instance_id=$1 ORDER BY id',
        [id],
      )) as { n: string; outcome: string; e: string | null }[]
    ).map(s => [s.n, s.outcome, ...(s.e ? [s.e] : [])].join(':'));
  /** What the maker of DOC_GRAPH types, with a file they uploaded. */
  const slipBy = async (who: Person): Promise<Input> => ({
    slipNote: 'Đã đếm đủ',
    idNumber: CITIZEN,
    slip: await uploadPdf(app.url, who.token),
  });
  const docInput = async () => ({ accountNumber: (await account()).number, amount: '5000000' });

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, {
      workflow: true,
      deposit: { perTx: 2_000_000_000n, approvalThreshold: THRESHOLD },
    });
    for (const [key, graph] of [
      ['sf-doc', DOC_GRAPH],
      ['sf-twice', TWICE_GRAPH],
      ['sf-pick', PICK_GRAPH],
      ['sf-pay', PAY_GRAPH],
      ['sf-lock', LOCK_GRAPH],
    ] as const) {
      await plant(key, graph);
    }
    starter = await person('maker', 'z-starter');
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

  // The first two cases count on the staff registered so far: keep them first.
  it('TC-SF-20 refuses a start, and leaves no run, when nobody can be picked for a step', async () => {
    const res = await start('sf-doc', await docInput()).expect(422);
    expect(res.body).toMatchObject({ errorCode: 'WORKFLOW_NO_ASSIGNEE' });
    expect(await q('SELECT count(*)::int AS n FROM workflow_instances')).toEqual([{ n: 0 }]);
  });

  it('TC-SF-21 picks the least busy of a kind, keeps the same person in a run, and never the starter', async () => {
    const [a, b] = [await person('maker', 'a-maker'), await person('maker', 'b-maker')];
    const [c, d] = [await person('checker', 'c-checker'), await person('checker', 'd-checker')];
    const run = await started('sf-twice', {});
    expect((await openTask(run)).assigneeId).toBe(a.id);
    await decide(a, (await openTask(run)).id, 'approved', { first: 'một' }).expect(200);
    expect((await openTask(run)).assigneeId).toBe(c.id);

    // Another run gives `a` work, so `b` is now the less busy maker.
    const other = await started('sf-twice', {});
    expect((await openTask(other)).assigneeId).toBe(a.id);

    await decide(c, (await openTask(run)).id, 'approved').expect(200);
    expect((await openTask(run)).assigneeId).toBe(a.id);

    const third = await started('sf-twice', {});
    expect((await openTask(third)).assigneeId).toBe(b.id);
    await decide(b, (await openTask(third)).id, 'approved', { first: 'ba' }).expect(200);
    expect((await openTask(third)).assigneeId).toBe(c.id);
    const fourth = await started('sf-twice', {});
    await decide((await openTask(fourth)).holder, (await openTask(fourth)).id, 'approved', {
      first: 'bốn',
    }).expect(200);
    expect((await openTask(fourth)).assigneeId).toBe(d.id);
  });

  it('TC-SF-01 one form: the start asks its own fields, the step the rest, and filled fields stay', async () => {
    const startable = (await get(starter, '/v1/workflows/startable').expect(200)).body as {
      key: string;
      fields: { key: string }[];
    }[];
    expect(startable.find(w => w.key === 'sf-doc')?.fields.map(f => f.key)).toEqual([
      'accountNumber',
      'amount',
    ]);
    const early = await start('sf-doc', { ...(await docInput()), slipNote: 'sớm' }).expect(422);
    expect(early.body.issues).toEqual([{ field: 'slipNote', code: 'UNKNOWN_FIELD' }]);

    const input = await docInput();
    const run = await started('sf-doc', input);
    const fill = await openTask(run);
    expect(fill.holder.id).not.toBe(starter.id);
    const listed = (await get(fill.holder, '/v1/workflow-tasks?status=open').expect(200)).body as {
      id: string;
      fillsFields: boolean;
    }[];
    expect(listed.find(t => t.id === fill.id)?.fillsFields).toBe(true);
    const shown = (await get(fill.holder, `/v1/workflow-tasks/${fill.id}`).expect(200)).body as {
      fields: { key: string }[];
      form: { key: string }[];
      review: unknown;
    };
    expect(shown.fields.map(f => f.key)).toEqual(['accountNumber', 'amount']);
    expect(shown.form.map(f => f.key)).toEqual(['slipNote', 'idNumber', 'slip', 'extra']);
    // A maker never gets the checker's view of the account.
    expect(shown.review).toBeNull();

    const missing = await decide(fill.holder, fill.id, 'approved').expect(422);
    expect(missing.body.issues).toEqual([
      { field: 'slipNote', code: 'REQUIRED' },
      { field: 'idNumber', code: 'REQUIRED' },
      { field: 'slip', code: 'REQUIRED' },
    ]);
    const foreign = await decide(fill.holder, fill.id, 'approved', {
      ...(await slipBy(fill.holder)),
      amount: '9000000',
    }).expect(422);
    expect(foreign.body.issues).toEqual([{ field: 'amount', code: 'UNKNOWN_FIELD' }]);
    const notMine = await decide(fill.holder, fill.id, 'approved', await slipBy(starter)).expect(
      422,
    );
    expect(notMine.body.issues).toEqual([{ field: 'slip', code: 'INVALID_FILE' }]);

    const typed = await slipBy(fill.holder);
    await decide(fill.holder, fill.id, 'approved', typed).expect(200);
    const approve = await openTask(run);
    expect(approve.nodeId).toBe('approve');
    const checked = (await get(approve.holder, `/v1/workflow-tasks/${approve.id}`).expect(200))
      .body as { fields: { key: string; value: string; fileId?: string }[]; form: unknown[] };
    expect(checked.form).toEqual([]);
    expect(Object.fromEntries(checked.fields.map(f => [f.key, f.value]))).toEqual({
      ...input,
      slipNote: 'Đã đếm đủ',
      // Only the checker who decides reads it in full.
      idNumber: CITIZEN,
      slip: 'chung-tu.pdf',
    });
    await get(approve.holder, `/v1/workflow-files/${typed.slip}`).expect(200);
    const seen = (await get(starter, `/v1/workflow-instances/${run}`).expect(200)).body as {
      fields: { key: string; value: string }[];
    };
    expect(seen.fields.find(f => f.key === 'idNumber')?.value).toBe('••••••••4567');

    const refused = await decide(approve.holder, approve.id, 'approved', {
      slipNote: 'đổi',
    }).expect(422);
    expect(refused.body.issues).toEqual([{ field: 'slipNote', code: 'UNKNOWN_FIELD' }]);
    await decide(approve.holder, approve.id, 'approved').expect(200);
    expect(await instance(run)).toMatchObject({ status: 'COMPLETED', input });

    const [stored] = (await q(
      'SELECT input, data IS NOT NULL AS sealed FROM workflow_task_inputs WHERE task_id=$1',
      [fill.id],
    )) as { input: Input; sealed: boolean }[];
    expect(stored).toEqual({
      input: { slipNote: 'Đã đếm đủ', idNumber: '••••••••4567', slip: typed.slip },
      sealed: true,
    });
    for (const table of ['audit_log', 'outbox_events']) {
      expect(
        await q(`SELECT count(*)::int AS n FROM ${table} t WHERE to_jsonb(t)::text LIKE $1`, [
          `%${CITIZEN}%`,
        ]),
      ).toEqual([{ n: 0 }]);
    }
    await expect(q('UPDATE workflow_task_inputs SET input = input')).rejects.toThrow();
    await expect(q('DELETE FROM workflow_task_inputs')).rejects.toThrow();
  });

  it('TC-SF-02 a rejection asks for no field, and a step with no fields takes none', async () => {
    const run = await started('sf-doc', await docInput());
    const fill = await openTask(run);
    await decide(fill.holder, fill.id, 'rejected').expect(200);
    expect((await instance(run)).status).toBe('REJECTED');
  });

  it('TC-SF-03 two people deciding one step at once: one is heard', async () => {
    const run = await started('sf-doc', await docInput());
    const fill = await openTask(run);
    const typed = await slipBy(fill.holder);
    const both = await Promise.all([
      decide(fill.holder, fill.id, 'approved', typed),
      decide(fill.holder, fill.id, 'approved', typed),
    ]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(
      await q('SELECT count(*)::int AS n FROM workflow_task_inputs WHERE task_id=$1', [fill.id]),
    ).toEqual([{ n: 1 }]);
  });

  it('TC-SF-04 the person of a step may be a maker named at the start, who names the checker', async () => {
    const clerk = await person('maker', 'clerk');
    const chosen = await person('checker', 'chosen');
    const run = await started('sf-pick', { clerk: clerk.id });
    const fill = await openTask(run);
    expect(fill.assigneeId).toBe(clerk.id);
    const self = await decide(clerk, fill.id, 'approved', { approver: starter.id }).expect(422);
    expect(self.body.issues).toEqual([{ field: 'approver', code: 'SELF_ASSIGN' }]);
    await decide(clerk, fill.id, 'approved', { approver: chosen.id }).expect(200);
    expect((await openTask(run)).assigneeId).toBe(chosen.id);
  });

  it('TC-SF-05 a maker finishing a step never counts as the approval of a deposit', async () => {
    const target = await account();
    const run = await started('sf-pay', {
      accountNumber: target.number,
      amount: (THRESHOLD + 1000n).toString(),
    });
    const fill = await openTask(run);
    const done = await decide(fill.holder, fill.id, 'approved', { memo: 'đủ' }).expect(200);
    expect(done.body).toEqual({ instanceStatus: 'FAILED' });
    expect(await instance(run)).toMatchObject({ errorCode: 'DEPOSIT_APPROVAL_REQUIRED' });
    expect(
      await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [target.accountId]),
    ).toEqual([{ b: '0' }]);
  });

  it.each([
    ['approved', 'confirm_maker'],
    ['rejected', 'release_maker'],
  ] as const)(
    'TC-SF-06 a maker step %s decides nothing about a locked account',
    async (decision, action) => {
      const target = await account();
      const run = await started('sf-lock', { accountNumber: target.number });
      const fill = await openTask(run);
      await decide(fill.holder, fill.id, decision, { memo: 'xem lại' }).expect(200);
      expect(await steps(run)).toContain(`${action}:failure:HUMAN_DECISION_REQUIRED`);
      const real = await openTask(run);
      expect(real.nodeId).toBe('decide');
      await decide(real.holder, real.id, 'rejected').expect(200);
      expect(await instance(run)).toMatchObject({ status: 'REJECTED' });
    },
  );
});

describe('migration 1795000058000: the values filled at a step', () => {
  it('TC-SF-30 reverts cleanly when empty, and refuses once a step has stored values', async () => {
    const db = await createTempDatabase();
    const table = () =>
      db.runner.query(`SELECT to_regclass('public.workflow_task_inputs')::text AS t`) as Promise<
        { t: string | null }[]
      >;
    /** Reverts migrations, newest first, up to and including the one under test. */
    const undo = async () => {
      for (;;) {
        const [last] = (await db.runner.query(
          'SELECT name FROM migrations ORDER BY id DESC LIMIT 1',
        )) as { name: string }[];
        await migrate(db.url, 'undoLast');
        if (last.name === 'AddWorkflowTaskInputs1795000058000') return;
      }
    };
    try {
      await migrate(db.url);
      await undo();
      expect(await table()).toEqual([{ t: null }]);
      await migrate(db.url);
      expect(await table()).toEqual([{ t: 'workflow_task_inputs' }]);
      const user = async () =>
        (
          (await db.runner.query(`INSERT INTO users (cognito_sub) VALUES ($1) RETURNING id`, [
            randomUUID(),
          ])) as { id: string }[]
        )[0].id;
      const [maker, checker] = [await user(), await user()];
      const [{ id: run }] = (await db.runner.query(
        `INSERT INTO workflow_instances (version_id, started_by, status, idempotency_key)
         SELECT v.id, $1, 'WAITING', 'k' FROM workflow_versions v
           JOIN workflow_definitions d ON d.id = v.definition_id WHERE d.key = 'fraud-review'
          LIMIT 1 RETURNING id`,
        [maker],
      )) as { id: string }[];
      const [{ id: task }] = (await db.runner.query(
        `INSERT INTO workflow_tasks (instance_id, node_id, assignee_id) VALUES ($1, 'fill', $2) RETURNING id`,
        [run, checker],
      )) as { id: string }[];
      await db.runner.query(
        `INSERT INTO workflow_task_inputs (task_id, instance_id, input) VALUES ($1, $2, '{"a":"b"}')`,
        [task, run],
      );
      await expect(undo()).rejects.toThrow(/Refusing to drop workflow_task_inputs/);
      expect(await table()).toEqual([{ t: 'workflow_task_inputs' }]);
    } finally {
      await db.drop();
    }
  });
});
