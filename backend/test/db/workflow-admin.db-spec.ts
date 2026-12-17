import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  COUNTER_DEPOSIT_GRAPH,
  CREATE_STAFF_GRAPH,
  type SeedGraph,
} from '@database/seeds/workflow-seed.graphs';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';

const THRESHOLD = 100_000_000n;

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
  email: string;
}

const clone = (graph: SeedGraph): SeedGraph => JSON.parse(JSON.stringify(graph)) as SeedGraph;

/**
 * The builder's API through real JWT/HTTP/PostgreSQL (ADR-25, W2): an admin makes a workflow, edits a draft,
 * checks it, publishes it and retires it. Every test makes its own workflow, so none of them changes what
 * another one sees; the two planted workflows are only read.
 */
describe('Workflow admin API', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let admin: Person;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (
    role: 'operator' | 'admin' | 'auditor',
    kind: Kind | null,
  ): Promise<Person> => {
    const sub = randomUUID();
    const token = await app.issuer.token(role, { sub });
    await request(app.url).get('/v1/identity/me').auth(token, { type: 'bearer' });
    const id = (
      (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[]
    )[0].id;
    const email = `${role}-${sub.slice(0, 8)}@dbs.local`;
    await q('INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,$3,$4)', [
      id,
      email,
      role,
      kind,
    ]);
    return { token, id, email };
  };
  const get = (path: string, who: Person = admin) =>
    request(app.url).get(`/v1${path}`).auth(who.token, { type: 'bearer' });
  const post = (path: string, body: object = {}, who: Person = admin) =>
    request(app.url).post(`/v1${path}`).auth(who.token, { type: 'bearer' }).send(body);
  const put = (path: string, body: object, who: Person = admin) =>
    request(app.url).put(`/v1${path}`).auth(who.token, { type: 'bearer' }).send(body);

  const create = async (
    startRoles: string[] = ['operator'],
    startKind: Kind | null = 'maker',
  ): Promise<{ id: string; versionId: string; key: string }> => {
    const key = `wf-${randomUUID().slice(0, 13)}`;
    const res = await post('/admin/workflows', {
      key,
      name: `Luồng ${key}`,
      startRoles,
      ...(startKind ? { startKind } : {}),
    }).expect(201);
    return { ...(res.body as { id: string; versionId: string }), key };
  };
  const save = (versionId: string, graph: object) =>
    put(`/admin/workflow-versions/${versionId}`, { graph });
  const publish = (versionId: string) => post(`/admin/workflow-versions/${versionId}/publish`);
  const draft = async (definitionId: string, fromVersionId?: string): Promise<string> => {
    const res = await post(
      `/admin/workflows/${definitionId}/versions`,
      fromVersionId ? { fromVersionId } : {},
    ).expect(201);
    return (res.body as { id: string }).id;
  };
  /** A workflow of its own whose published version 1 is the counter-deposit graph. */
  const publishedDeposit = async () => {
    const made = await create();
    await save(made.versionId, COUNTER_DEPOSIT_GRAPH).expect(200);
    await publish(made.versionId).expect(200);
    return made;
  };
  const statuses = (definitionId: string) =>
    q(`SELECT version, status FROM workflow_versions WHERE definition_id=$1 ORDER BY version`, [
      definitionId,
    ]) as Promise<{ version: number; status: string }[]>;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, {
      workflow: true,
      deposit: { perTx: 2_000_000_000n, approvalThreshold: THRESHOLD },
    });
    admin = await person('admin', null);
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

  describe('what the review of the branch found', () => {
    const graphOf = async (versionId: string) =>
      (await get(`/admin/workflow-versions/${versionId}`).expect(200)).body as {
        revision: string;
        status: string;
        graph: { nodes: { label: string }[] };
      };
    const relabelled = (label: string) => {
      const copy = JSON.parse(JSON.stringify(COUNTER_DEPOSIT_GRAPH)) as {
        nodes: { label: string }[];
      };
      copy.nodes[0].label = label;
      return copy;
    };

    it('TC-WF-272 a workflow only checkers could start is refused: Start Flow is not open to them', async () => {
      await post('/admin/workflows', {
        key: `wf-${randomUUID().slice(0, 13)}`,
        name: 'Chỉ checker',
        startRoles: ['operator'],
        startKind: 'checker',
      }).expect(400);
    });

    it('TC-WF-273 a save based on a draft someone else has changed since is 409 and changes nothing', async () => {
      const made = await create();
      const opened = await graphOf(made.versionId);
      const theirs = await put(`/admin/workflow-versions/${made.versionId}`, {
        graph: relabelled('Của B'),
        revision: opened.revision,
      }).expect(200);
      const mine = await put(`/admin/workflow-versions/${made.versionId}`, {
        graph: relabelled('Của A'),
        revision: opened.revision,
      }).expect(409);
      expect((mine.body as { errorCode: string }).errorCode).toBe('WORKFLOW_VERSION_LOCKED');
      const now = await graphOf(made.versionId);
      expect(now.graph.nodes[0].label).toBe('Của B');
      expect((theirs.body as { revision: string }).revision).toBe(now.revision);
    });

    it('TC-WF-274 a publish of a draft someone else has changed since is 409 and publishes nothing', async () => {
      const made = await create();
      const first = await put(`/admin/workflow-versions/${made.versionId}`, {
        graph: relabelled('A đã xem'),
      }).expect(200);
      const seen = (first.body as { revision: string }).revision;
      await save(made.versionId, relabelled('B sửa sau')).expect(200);
      const refused = await post(`/admin/workflow-versions/${made.versionId}/publish`, {
        revision: seen,
      }).expect(409);
      expect((refused.body as { errorCode: string }).errorCode).toBe('WORKFLOW_VERSION_LOCKED');
      const now = await graphOf(made.versionId);
      expect(now.status).toBe('draft');
      await post(`/admin/workflow-versions/${made.versionId}/publish`, {
        revision: now.revision,
      }).expect(200);
    });
  });

  describe('workflows and versions', () => {
    it('TC-WF-230 a new workflow has a draft version 1 with a Start and an End, and is listed', async () => {
      const made = await create(['operator'], 'maker');
      const detail = await get(`/admin/workflow-versions/${made.versionId}`).expect(200);
      expect(detail.body).toEqual({
        id: made.versionId,
        definitionId: made.id,
        workflowKey: made.key,
        workflowName: `Luồng ${made.key}`,
        version: 1,
        status: 'draft',
        revision: expect.stringMatching(/^[0-9a-f]{32}$/),
        graph: {
          nodes: [
            expect.objectContaining({ type: 'start', config: { fields: [] } }),
            expect.objectContaining({ type: 'end', config: { result: 'completed' } }),
          ],
          edges: [],
        },
      });
      const list = await get('/admin/workflows').expect(200);
      expect(list.body).toContainEqual({
        id: made.id,
        key: made.key,
        name: `Luồng ${made.key}`,
        description: '',
        startRoles: ['operator'],
        startKind: 'maker',
        publishedVersion: null,
        createdAt: expect.any(String),
      });
      expect(list.body).toContainEqual(
        expect.objectContaining({ key: 'counter-deposit', publishedVersion: 5 }),
      );
    });

    it('TC-WF-231 a key that is taken is 409 WORKFLOW_KEY_TAKEN', async () => {
      const res = await post('/admin/workflows', {
        key: 'counter-deposit',
        name: 'Trùng',
        startRoles: ['operator'],
      }).expect(409);
      expect(res.body.errorCode).toBe('WORKFLOW_KEY_TAKEN');
    });

    it.each([
      ['a key with a capital', { key: 'Abc', name: 'x', startRoles: ['admin'] }],
      ['no name', { key: 'abc', startRoles: ['admin'] }],
      ['a name of spaces', { key: 'abc', name: '   ', startRoles: ['admin'] }],
      ['no roles', { key: 'abc', name: 'x', startRoles: [] }],
      ['a customer role', { key: 'abc', name: 'x', startRoles: ['customer'] }],
      ['a kind for an admin', { key: 'abc', name: 'x', startRoles: ['admin'], startKind: 'maker' }],
      [
        'a kind for two roles',
        { key: 'abc', name: 'x', startRoles: ['operator', 'admin'], startKind: 'maker' },
      ],
    ])('TC-WF-232 refuses %s with 400 and writes nothing', async (_name, body) => {
      await post('/admin/workflows', body).expect(400);
      expect(await q(`SELECT 1 FROM workflow_definitions WHERE key IN ('abc','Abc')`)).toEqual([]);
    });

    it('TC-WF-233 a new draft copies the published graph and takes the next number; versions say who made them', async () => {
      const made = await publishedDeposit();
      const second = await draft(made.id);
      const detail = await get(`/admin/workflow-versions/${second}`).expect(200);
      expect(detail.body).toMatchObject({ version: 2, status: 'draft' });
      expect(detail.body.graph).toEqual(COUNTER_DEPOSIT_GRAPH);
      const list = await get(`/admin/workflows/${made.id}/versions`).expect(200);
      expect(list.body).toEqual([
        {
          id: second,
          version: 2,
          status: 'draft',
          createdAt: expect.any(String),
          publishedAt: null,
          createdBy: admin.email,
        },
        {
          id: made.versionId,
          version: 1,
          status: 'published',
          createdAt: expect.any(String),
          publishedAt: expect.any(String),
          createdBy: admin.email,
        },
      ]);
    });

    it('TC-WF-234 a new draft can copy a named version, but not the version of another workflow', async () => {
      const made = await create(['admin'], null);
      await save(made.versionId, CREATE_STAFF_GRAPH).expect(200);
      const copy = await draft(made.id, made.versionId);
      expect((await get(`/admin/workflow-versions/${copy}`).expect(200)).body.graph).toEqual(
        CREATE_STAFF_GRAPH,
      );
      const empty = await draft(made.id);
      expect((await get(`/admin/workflow-versions/${empty}`).expect(200)).body.graph.edges).toEqual(
        [],
      );
      const other = await create();
      const res = await post(`/admin/workflows/${made.id}/versions`, {
        fromVersionId: other.versionId,
      }).expect(404);
      expect(res.body.errorCode).toBe('WORKFLOW_NOT_FOUND');
    });

    it('TC-WF-235 two new drafts at once get two different numbers', async () => {
      const made = await create();
      const results = await Promise.all(
        [1, 2, 3].map(() => post(`/admin/workflows/${made.id}/versions`)),
      );
      expect(results.map(r => r.status)).toEqual([201, 201, 201]);
      expect((await statuses(made.id)).map(v => v.version)).toEqual([1, 2, 3, 4]);
    });

    it('TC-WF-236 an unknown workflow or version is 404 WORKFLOW_NOT_FOUND, and an id that is not a UUID is 400', async () => {
      const id = randomUUID();
      for (const res of [
        await get(`/admin/workflows/${id}/versions`),
        await post(`/admin/workflows/${id}/versions`),
        await get(`/admin/workflow-versions/${id}`),
        await save(id, COUNTER_DEPOSIT_GRAPH),
        await post(`/admin/workflow-versions/${id}/validate`),
        await publish(id),
        await post(`/admin/workflow-versions/${id}/deactivate`),
      ]) {
        expect(res.status).toBe(404);
        expect(res.body.errorCode).toBe('WORKFLOW_NOT_FOUND');
      }
      await get('/admin/workflow-versions/abc').expect(400);
      await get('/admin/workflows/abc/versions').expect(400);
    });

    it('TC-WF-237 the actions a node may call, with the parameters they need', async () => {
      const res = await get('/admin/workflow-actions').expect(200);
      expect(res.body).toEqual([
        { name: 'confirm_lock', requiredParams: ['accountNumber'] },
        { name: 'create_staff_account', requiredParams: ['email', 'role'] },
        { name: 'deposit', requiredParams: ['accountNumber', 'amount'] },
        { name: 'release_lock', requiredParams: ['accountNumber'] },
        { name: 'review_lock', requiredParams: ['accountNumber'] },
      ]);
    });
  });

  describe('saving a draft', () => {
    it('TC-WF-240 stores an unfinished graph', async () => {
      const made = await create();
      const graph = clone(COUNTER_DEPOSIT_GRAPH);
      graph.edges = [];
      await save(made.versionId, graph).expect(200);
      expect((await get(`/admin/workflow-versions/${made.versionId}`)).body.graph).toEqual(graph);
    });

    const node = { id: 'a', type: 'end', label: 'A', position: { x: 0, y: 0 }, config: {} };
    const many = <T>(n: number, make: (i: number) => T): T[] =>
      Array.from({ length: n }, (_, i) => make(i));
    it.each<[string, string, object]>([
      ['51 nodes', 'TOO_LARGE', { nodes: many(51, i => ({ ...node, id: `n${i}` })), edges: [] }],
      [
        '201 edges',
        'TOO_LARGE',
        { nodes: [], edges: many(201, i => ({ id: `e${i}`, from: 'a', to: 'b', label: 'next' })) },
      ],
      ['two nodes with one id', 'MALFORMED', { nodes: [node, node], edges: [] }],
      [
        'a node without a position',
        'MALFORMED',
        { nodes: [{ ...node, position: undefined }], edges: [] },
      ],
      [
        'a position that is not a number',
        'MALFORMED',
        { nodes: [{ ...node, position: { x: 'NaN', y: 0 } }], edges: [] },
      ],
      ['a config that is a list', 'MALFORMED', { nodes: [{ ...node, config: [] }], edges: [] }],
      ['a NUL in a label', 'MALFORMED', { nodes: [{ ...node, label: 'a\u0000b' }], edges: [] }],
    ])(
      'TC-WF-241 refuses %s with 422 %s and keeps the stored graph',
      async (_name, code, graph) => {
        const made = await create();
        const before = (await get(`/admin/workflow-versions/${made.versionId}`)).body.graph;
        const res = await save(made.versionId, graph).expect(422);
        expect(res.body.errorCode).toBe('WORKFLOW_VALIDATION_FAILED');
        expect(res.body.issues).toEqual([{ code, message: expect.any(String) }]);
        expect((await get(`/admin/workflow-versions/${made.versionId}`)).body.graph).toEqual(
          before,
        );
      },
    );

    it('TC-WF-242 a body beyond what the API reads is refused before the graph is looked at, and nothing is stored', async () => {
      const made = await create();
      const before = (await get(`/admin/workflow-versions/${made.versionId}`)).body.graph;
      await save(made.versionId, {
        nodes: [{ ...node, config: { text: 'x'.repeat(300 * 1024) } }],
        edges: [],
      }).expect(413);
      expect((await get(`/admin/workflow-versions/${made.versionId}`)).body.graph).toEqual(before);
    });

    it('TC-WF-243 a published or retired version is locked, even against the graph it already has', async () => {
      const made = await publishedDeposit();
      const same = await save(made.versionId, COUNTER_DEPOSIT_GRAPH).expect(409);
      expect(same.body.errorCode).toBe('WORKFLOW_VERSION_LOCKED');
      await post(`/admin/workflow-versions/${made.versionId}/deactivate`).expect(200);
      const retired = await save(made.versionId, COUNTER_DEPOSIT_GRAPH).expect(409);
      expect(retired.body.errorCode).toBe('WORKFLOW_VERSION_LOCKED');
    });
  });

  describe('checking and publishing', () => {
    it('TC-WF-250 validate lists what is wrong with a draft, nothing for a finished one, and writes nothing', async () => {
      const made = await create();
      const unfinished = await post(`/admin/workflow-versions/${made.versionId}/validate`).expect(
        200,
      );
      expect(unfinished.body.issues).toContainEqual(
        expect.objectContaining({ code: 'MISSING_EDGE', nodeId: 'start' }),
      );
      await save(made.versionId, COUNTER_DEPOSIT_GRAPH).expect(200);
      const finished = await post(`/admin/workflow-versions/${made.versionId}/validate`).expect(
        200,
      );
      expect(finished.body).toEqual({ issues: [] });
      expect(await statuses(made.id)).toEqual([{ version: 1, status: 'draft' }]);
    });

    it('TC-WF-251 publishing a graph that is not valid is 422 with the node, and the version stays a draft', async () => {
      const made = await create();
      const graph = clone(COUNTER_DEPOSIT_GRAPH);
      graph.edges = graph.edges.filter(edge => edge.id !== 'big:false');
      await save(made.versionId, graph).expect(200);
      const res = await publish(made.versionId).expect(422);
      expect(res.body.errorCode).toBe('WORKFLOW_VALIDATION_FAILED');
      expect(res.body.issues).toContainEqual(
        expect.objectContaining({ code: 'MISSING_EDGE', nodeId: 'big' }),
      );
      expect(await statuses(made.id)).toEqual([{ version: 1, status: 'draft' }]);
    });

    it.each<[string, string[], Kind | null, SeedGraph, string]>([
      ['staff creation started by a maker', ['operator'], 'maker', CREATE_STAFF_GRAPH, 'create'],
      [
        'staff creation started by admin or operator',
        ['admin', 'operator'],
        null,
        CREATE_STAFF_GRAPH,
        'create',
      ],
      ['a deposit started by an admin', ['admin'], null, COUNTER_DEPOSIT_GRAPH, 'pay_direct'],
      [
        'a deposit started by any operator',
        ['operator'],
        null,
        COUNTER_DEPOSIT_GRAPH,
        'pay_direct',
      ],
    ])(
      'TC-WF-252 an action keeps the starters it was written for: %s is refused',
      async (_name, roles, kind, graph, nodeId) => {
        const made = await create(roles, kind);
        await save(made.versionId, graph).expect(200);
        const res = await publish(made.versionId).expect(422);
        expect(res.body.issues).toContainEqual(
          expect.objectContaining({ code: 'ACTION_NOT_ALLOWED', nodeId }),
        );
        expect(await statuses(made.id)).toEqual([{ version: 1, status: 'draft' }]);
      },
    );

    it('TC-WF-253 publishing version 2 retires version 1 and the workflow stays startable', async () => {
      const maker = await person('operator', 'maker');
      const made = await publishedDeposit();
      const second = await draft(made.id);
      const res = await publish(second).expect(200);
      expect(res.body).toEqual({ id: second, version: 2 });
      expect(await statuses(made.id)).toEqual([
        { version: 1, status: 'inactive' },
        { version: 2, status: 'published' },
      ]);
      const startable = await get('/workflows/startable', maker).expect(200);
      expect(startable.body).toContainEqual(expect.objectContaining({ key: made.key, version: 2 }));
    });

    it('TC-WF-254 a version is published once', async () => {
      const made = await publishedDeposit();
      const again = await publish(made.versionId).expect(409);
      expect(again.body.errorCode).toBe('WORKFLOW_VERSION_LOCKED');
      expect(await statuses(made.id)).toEqual([{ version: 1, status: 'published' }]);
    });

    it('TC-WF-255 two admins publishing two drafts at the same moment: one wins, the other is 409', async () => {
      const made = await publishedDeposit();
      const [a, b] = [await draft(made.id), await draft(made.id)];
      // Hold the published row, so both requests are inside their transaction before either can finish.
      const holder = db.runner.connection.createQueryRunner();
      await holder.connect();
      let pending: Promise<request.Response[]>;
      try {
        await holder.startTransaction();
        await holder.query('SELECT 1 FROM workflow_versions WHERE id=$1 FOR UPDATE', [
          made.versionId,
        ]);
        pending = Promise.all([publish(a), publish(b)]);
        const deadline = Date.now() + 1500;
        for (;;) {
          const [{ n }] = (await q(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          )) as { n: number }[];
          if (n >= 2) break;
          if (Date.now() > deadline) throw new Error(`Only ${n} publishes reached the lock`);
          await new Promise(resolve => setTimeout(resolve, 20));
        }
      } finally {
        if (holder.isTransactionActive) await holder.rollbackTransaction();
        await holder.release();
      }
      const results = await pending;
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      expect(results.find(r => r.status === 409)?.body.errorCode).toBe('WORKFLOW_VERSION_LOCKED');
      const after = await statuses(made.id);
      expect(after.map(v => v.status).sort()).toEqual(['draft', 'inactive', 'published']);
    });
  });

  describe('retiring', () => {
    it('TC-WF-260 only a published version can be retired', async () => {
      const made = await create();
      const asDraft = await post(`/admin/workflow-versions/${made.versionId}/deactivate`).expect(
        409,
      );
      expect(asDraft.body.errorCode).toBe('WORKFLOW_VERSION_LOCKED');
      const published = await publishedDeposit();
      await post(`/admin/workflow-versions/${published.versionId}/deactivate`).expect(200);
      await post(`/admin/workflow-versions/${published.versionId}/deactivate`).expect(409);
    });

    it('TC-WF-261 retiring the only published version takes the workflow out of Start Flow, and a run already waiting still finishes', async () => {
      const maker = await person('operator', 'maker');
      const checker = await person('operator', 'checker');
      const target = await seedDepositTarget(db.runner, 'ACTIVE');
      const [{ number }] = (await q('SELECT account_number AS number FROM accounts WHERE id=$1', [
        target.accountId,
      ])) as { number: string }[];
      const made = await publishedDeposit();
      const input = {
        accountNumber: number,
        amount: (THRESHOLD + 1n).toString(),
        approver: checker.id,
      };
      const started = await post(`/workflows/${made.key}/start`, { input }, maker)
        .set('Idempotency-Key', randomUUID())
        .expect(202);
      expect(started.body.status).toBe('WAITING');

      await post(`/admin/workflow-versions/${made.versionId}/deactivate`).expect(200);
      const startable = await get('/workflows/startable', maker).expect(200);
      expect((startable.body as { key: string }[]).map(w => w.key)).not.toContain(made.key);
      await post(`/workflows/${made.key}/start`, { input }, maker)
        .set('Idempotency-Key', randomUUID())
        .expect(404);

      const [{ id: taskId }] = (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [
        (started.body as { instanceId: string }).instanceId,
      ])) as { id: string }[];
      const done = await post(
        `/workflow-tasks/${taskId}/decide`,
        { decision: 'approved' },
        checker,
      ).expect(200);
      expect(done.body).toEqual({ instanceStatus: 'COMPLETED' });
    });
  });

  describe('who and what is recorded', () => {
    it.each(['operator', 'auditor', 'customer'])(
      'TC-WF-270 %s gets 403 on every admin route',
      async role => {
        const token = await app.issuer.token(role as 'operator', { sub: randomUUID() });
        const id = randomUUID();
        const calls: [string, string, object?][] = [
          ['get', '/admin/workflows'],
          ['post', '/admin/workflows', { key: 'nope', name: 'x', startRoles: ['admin'] }],
          ['get', `/admin/workflows/${id}/versions`],
          ['post', `/admin/workflows/${id}/versions`, {}],
          ['get', `/admin/workflow-versions/${id}`],
          ['put', `/admin/workflow-versions/${id}`, { graph: { nodes: [], edges: [] } }],
          ['post', `/admin/workflow-versions/${id}/validate`, {}],
          ['post', `/admin/workflow-versions/${id}/publish`, {}],
          ['post', `/admin/workflow-versions/${id}/deactivate`, {}],
          ['get', '/admin/workflow-actions'],
        ];
        for (const [method, path, body] of calls) {
          const agent = request(app.url)
            [method as 'get' | 'post' | 'put'](`/v1${path}`)
            .auth(token, { type: 'bearer' });
          const res = await (body ? agent.send(body) : agent);
          expect({ method, path, status: res.status }).toEqual({ method, path, status: 403 });
        }
      },
    );

    it('TC-WF-271 creating, publishing and retiring are audited by id, and no line holds the graph or the name', async () => {
      const made = await publishedDeposit();
      const second = await draft(made.id);
      await publish(second).expect(200);
      await post(`/admin/workflow-versions/${second}/deactivate`).expect(200);
      const rows = (await q(
        `SELECT action, target_id AS "targetId", actor_user_id AS actor, coalesce(metadata::text,'') AS m
           FROM audit_log
          WHERE target_type = 'workflow_version' AND target_id = ANY($1::text[])
          ORDER BY id`,
        [[made.versionId, second]],
      )) as { action: string; targetId: string; actor: string; m: string }[];
      expect(rows.map(r => `${r.action} ${r.targetId}`)).toEqual([
        `workflow.version.create ${made.versionId}`,
        `workflow.version.publish ${made.versionId}`,
        `workflow.version.create ${second}`,
        `workflow.version.deactivate ${made.versionId}`,
        `workflow.version.publish ${second}`,
        `workflow.version.deactivate ${second}`,
      ]);
      expect(new Set(rows.map(r => r.actor))).toEqual(new Set([admin.id]));
      expect(rows.map(r => r.m).join()).not.toMatch(/nodes|accountNumber|Luồng|@dbs/);
    });
  });
});
