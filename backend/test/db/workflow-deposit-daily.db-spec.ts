import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { COUNTER_DEPOSIT_GRAPH } from '../../src/database/seeds/workflow-seed.graphs';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { cashOf, PAYER, startWithFiles, uploadPdf } from '../support/counter-deposit';
import { checkLedgerInvariants } from '../support/invariants';

const THRESHOLD = 100_000_000n;
const M = (millions: number) => String(millions * 1_000_000);

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
}
type Graph = { nodes: unknown[]; edges: unknown[] };

/**
 * Four eyes on counter deposits is a rule about the account's day, not about one request: what was
 * deposited today and what is waiting for a checker count against the threshold, and the server holds
 * that whatever graph an admin published.
 */
describe('Counter deposits against the daily approval threshold', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let maker: Person;
  let checker: Person;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (kind: Kind): Promise<Person> => {
    const sub = randomUUID();
    const token = await app.issuer.token('operator', { sub });
    await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
    const [{ id }] = (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as {
      id: string;
    }[];
    await q(`INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,'operator',$3)`, [
      id,
      `${sub}@dbs.local`,
      kind,
    ]);
    return { token, id };
  };
  const start = (input: Record<string, string>, key = 'counter-deposit') =>
    startWithFiles(
      app.url,
      maker.token,
      key === 'counter-deposit' ? ['depositSlip', 'fundsDocument'] : [],
      files =>
        request(app.url)
          .post(`/v1/workflows/${key}/start`)
          .auth(maker.token, { type: 'bearer' })
          .set('Idempotency-Key', randomUUID())
          .send({
            input:
              key === 'counter-deposit'
                ? { ...PAYER, cashCount: cashOf(input.amount), ...files, ...input }
                : input,
          }),
    );
  const approve = async (instanceId: string) => {
    const [{ id }] = (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [
      instanceId,
    ])) as { id: string }[];
    return request(app.url)
      .post(`/v1/workflow-tasks/${id}/decide`)
      .auth(checker.token, { type: 'bearer' })
      .send({ decision: 'approved' });
  };
  const account = async () => {
    const target = await seedDepositTarget(db.runner);
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      target.accountId,
    ])) as { n: string }[];
    return { ...target, number: n };
  };
  const balance = async (id: string) =>
    ((await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [id])) as { b: string }[])[0]
      .b;
  const deposit = async (number: string, amount: string) => {
    const res = await start({ accountNumber: number, amount }).expect(202);
    expect(res.body.status).toBe('COMPLETED');
  };
  const remaining = async (number: string) =>
    (
      await request(app.url)
        .get(`/v1/workflow-deposit-allowance?accountNumber=${number}`)
        .auth(maker.token, { type: 'bearer' })
        .expect(200)
    ).body as { remaining: string };
  const errorCodeOf = async (instanceId: string) =>
    (
      (await q('SELECT error_code AS e FROM workflow_instances WHERE id=$1', [instanceId])) as {
        e: string | null;
      }[]
    )[0].e;

  /** A published workflow a maker can start, with the graph an admin chose. */
  const publish = async (key: string, graph: Graph) => {
    const [{ id }] = (await q(
      `INSERT INTO workflow_definitions (key, name, start_roles, start_kind)
       VALUES ($1, $1, ARRAY['operator'], 'maker') RETURNING id`,
      [key],
    )) as { id: string }[];
    await q(
      `INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       VALUES ($1, 1, 'published', $2::jsonb, now())`,
      [id, JSON.stringify(graph)],
    );
  };

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, {
      workflow: true,
      deposit: { perTx: 2_000_000_000n, approvalThreshold: THRESHOLD },
    });
    maker = await person('maker');
    checker = await person('checker');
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

  it('TC-WF-200 a deposit split in three is stopped at the part that crosses the threshold', async () => {
    const target = await account();
    await deposit(target.number, M(84));

    const second = await start({ accountNumber: target.number, amount: M(84) }).expect(422);
    expect(second.body.errorCode).toBe('WORKFLOW_INPUT_INVALID');
    expect(second.body.issues).toEqual([{ field: 'approver', code: 'REQUIRED' }]);
    expect(await balance(target.accountId)).toBe(M(84));

    const named = await start({
      accountNumber: target.number,
      amount: M(84),
      approver: checker.id,
    }).expect(202);
    expect(named.body.status).toBe('WAITING');
    expect(await balance(target.accountId)).toBe(M(84));
  });

  it('TC-WF-201 the day total may reach the threshold exactly, not one dong more', async () => {
    const target = await account();
    await deposit(target.number, M(60));
    await deposit(target.number, M(40));
    await start({ accountNumber: target.number, amount: '1000' }).expect(422);
  });

  it('TC-WF-202 what waits for a checker counts, what a checker rejected does not', async () => {
    const target = await account();
    const waiting = await start({
      accountNumber: target.number,
      amount: M(150),
      approver: checker.id,
    }).expect(202);
    expect(waiting.body.status).toBe('WAITING');
    await start({ accountNumber: target.number, amount: M(10) }).expect(422);

    const [{ id }] = (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [
      waiting.body.instanceId,
    ])) as { id: string }[];
    await request(app.url)
      .post(`/v1/workflow-tasks/${id}/decide`)
      .auth(checker.token, { type: 'bearer' })
      .send({ decision: 'rejected' })
      .expect(200);
    await deposit(target.number, M(10));
  });

  it('TC-WF-203 an approved deposit counts for the rest of the day', async () => {
    const target = await account();
    const waiting = await start({
      accountNumber: target.number,
      amount: M(150),
      approver: checker.id,
    }).expect(202);
    expect((await approve(waiting.body.instanceId)).body).toEqual({ instanceStatus: 'COMPLETED' });
    await start({ accountNumber: target.number, amount: '1000' }).expect(422);
  });

  it('TC-WF-204 yesterday (Vietnam time) does not count, and neither does another account', async () => {
    const target = await account();
    const other = await account();
    await deposit(target.number, M(100));
    await deposit(other.number, M(100));
    await q('BEGIN');
    await q('SET LOCAL session_replication_role = replica');
    await q(
      `UPDATE ledger_entries
          SET created_at = (date_trunc('day', now() AT TIME ZONE 'Asia/Ho_Chi_Minh')
                            AT TIME ZONE 'Asia/Ho_Chi_Minh') - interval '1 second'
        WHERE account_id = $1`,
      [target.accountId],
    );
    await q('COMMIT');
    await deposit(target.number, M(100));
    await start({ accountNumber: other.number, amount: '1000' }).expect(422);
  });

  it('TC-WF-205 the allowance goes down by what was deposited today', async () => {
    const target = await account();
    expect(await remaining(target.number)).toEqual({ remaining: THRESHOLD.toString() });
    await deposit(target.number, M(30));
    expect(await remaining(target.number)).toEqual({ remaining: M(70) });
  });

  it('TC-WF-206 parallel deposits of 84 million to one account: exactly one goes through', async () => {
    const target = await account();
    const answers = await Promise.all(
      Array.from({ length: 5 }, () => start({ accountNumber: target.number, amount: M(84) })),
    );
    expect(answers.map(res => res.status).sort()).toEqual([202, 422, 422, 422, 422]);
    expect(await balance(target.accountId)).toBe(M(84));
  });

  it('TC-WF-215 a retry that overlaps its own first request is answered with that run, and posts once', async () => {
    const target = await account();
    const key = randomUUID();
    const depositSlip = await uploadPdf(app.url, maker.token);
    const send = () =>
      request(app.url)
        .post('/v1/workflows/counter-deposit/start')
        .auth(maker.token, { type: 'bearer' })
        .set('Idempotency-Key', key)
        .send({
          input: {
            ...PAYER,
            depositSlip,
            accountNumber: target.number,
            amount: M(60),
            cashCount: cashOf(M(60)),
          },
        })
        .then(res => res);
    const other = new DataSource({ type: 'postgres', url: db.url });
    await other.initialize();
    const holder = other.createQueryRunner();
    try {
      await holder.startTransaction();
      await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `deposit-allowance:${target.number}`,
      ]);
      // Both requests look up the key, find nothing, and queue on the account.
      const both = [send(), send()];
      let queued = 0;
      for (let i = 0; i < 100 && queued < 2; i++) {
        await new Promise(resolve => setTimeout(resolve, 100));
        const rows = (await q(
          `SELECT count(*)::int AS n FROM pg_locks
            WHERE locktype = 'advisory' AND NOT granted
              AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        )) as { n: number }[];
        queued = rows[0].n;
      }
      expect(queued).toBe(2);
      await holder.commitTransaction();
      const [first, second] = await Promise.all(both);
      expect([first.status, second.status]).toEqual([202, 202]);
      expect(second.body.instanceId).toBe(first.body.instanceId);
      expect(await balance(target.accountId)).toBe(M(60));
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
      await other.destroy();
    }
  });

  it('TC-WF-207 a start waits for a concurrent run on the same account and sees what it left waiting', async () => {
    const target = await account();
    const other = new DataSource({ type: 'postgres', url: db.url });
    await other.initialize();
    const holder = other.createQueryRunner();
    try {
      await holder.startTransaction();
      await holder.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `deposit-allowance:${target.number}`,
      ]);
      // A run of 150 million that will be waiting for its checker once this transaction commits.
      await holder.query(
        `INSERT INTO workflow_instances (version_id, started_by, status, input, idempotency_key)
         SELECT v.id, $1, 'WAITING', $2::jsonb, $3
           FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
          WHERE d.key = 'counter-deposit' AND v.status = 'published'`,
        [maker.id, JSON.stringify({ accountNumber: target.number, amount: M(150) }), randomUUID()],
      );
      let answered = false;
      const racing = start({ accountNumber: target.number, amount: M(10) }).then(res => {
        answered = true;
        return res;
      });
      await new Promise(resolve => setTimeout(resolve, 700));
      expect(answered).toBe(false);
      await holder.commitTransaction();
      expect((await racing).status).toBe(422);
      expect(await balance(target.accountId)).toBe('0');
    } finally {
      if (holder.isTransactionActive) await holder.rollbackTransaction();
      await holder.release();
      await other.destroy();
    }
  });

  it('TC-WF-214 a run that was waiting on the version before the daily rule still completes', async () => {
    const target = await account();
    const [{ id }] = (await q(
      `INSERT INTO workflow_instances (version_id, started_by, status, current_node, input, idempotency_key)
       SELECT v.id, $1, 'WAITING', 'approve', $2::jsonb, $3
         FROM workflow_versions v JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE d.key = 'counter-deposit' AND v.version = 1 AND v.status = 'inactive'
       RETURNING id`,
      [
        maker.id,
        JSON.stringify({ accountNumber: target.number, amount: M(150), approver: checker.id }),
        randomUUID(),
      ],
    )) as { id: string }[];
    await q(
      `INSERT INTO workflow_tasks (instance_id, node_id, assignee_id, status) VALUES ($1, 'approve', $2, 'OPEN')`,
      [id, checker.id],
    );
    expect(await remaining(target.number)).toEqual({ remaining: '0' });
    expect((await approve(id)).body).toEqual({ instanceStatus: 'COMPLETED' });
    expect(await balance(target.accountId)).toBe(M(150));
  });

  describe('whatever graph an admin published', () => {
    const noGuard: Graph = {
      nodes: [
        COUNTER_DEPOSIT_GRAPH.nodes.find(node => node.id === 'start'),
        COUNTER_DEPOSIT_GRAPH.nodes.find(node => node.id === 'pay_direct'),
        COUNTER_DEPOSIT_GRAPH.nodes.find(node => node.id === 'ok'),
        COUNTER_DEPOSIT_GRAPH.nodes.find(node => node.id === 'err'),
      ],
      edges: [
        { id: 'e1', from: 'start', to: 'pay_direct', label: 'next' },
        { id: 'e2', from: 'pay_direct', to: 'ok', label: 'success' },
        { id: 'e3', from: 'pay_direct', to: 'err', label: 'failure' },
      ],
    };

    it('TC-WF-208 no Guard at all: above the threshold the deposit is refused, with an audit line', async () => {
      await publish('deposit-no-guard', noGuard);
      const target = await account();
      const res = await start(
        { accountNumber: target.number, amount: M(150), approver: checker.id },
        'deposit-no-guard',
      ).expect(202);
      expect(res.body.status).toBe('FAILED');
      expect(await errorCodeOf(res.body.instanceId)).toBe('DEPOSIT_APPROVAL_REQUIRED');
      expect(await balance(target.accountId)).toBe('0');
      const audit = (await q(
        `SELECT outcome, metadata->>'reason' AS reason FROM audit_log
          WHERE action = 'deposit' AND target_id = $1`,
        [target.accountId],
      )) as { outcome: string; reason: string }[];
      expect(audit).toEqual([{ outcome: 'DENIED', reason: 'DEPOSIT_APPROVAL_REQUIRED' }]);
    });

    it('TC-WF-209 the old Guard on the amount alone: the split is refused at the deposit', async () => {
      await publish('deposit-old-guard', COUNTER_DEPOSIT_GRAPH);
      const target = await account();
      const first = await start(
        { accountNumber: target.number, amount: M(84) },
        'deposit-old-guard',
      ).expect(202);
      expect(first.body.status).toBe('COMPLETED');
      const second = await start(
        { accountNumber: target.number, amount: M(84) },
        'deposit-old-guard',
      ).expect(202);
      expect(second.body.status).toBe('FAILED');
      expect(await errorCodeOf(second.body.instanceId)).toBe('DEPOSIT_APPROVAL_REQUIRED');
      expect(await balance(target.accountId)).toBe(M(84));
    });

    it('TC-WF-210 two deposit nodes in one run add up', async () => {
      const node = (id: string) => ({
        ...COUNTER_DEPOSIT_GRAPH.nodes.find(n => n.id === 'pay_direct'),
        id,
      });
      await publish('deposit-twice', {
        nodes: [noGuard.nodes[0], node('a'), node('b'), noGuard.nodes[2], noGuard.nodes[3]],
        edges: [
          { id: 'e1', from: 'start', to: 'a', label: 'next' },
          { id: 'e2', from: 'a', to: 'b', label: 'success' },
          { id: 'e3', from: 'a', to: 'err', label: 'failure' },
          { id: 'e4', from: 'b', to: 'ok', label: 'success' },
          { id: 'e5', from: 'b', to: 'err', label: 'failure' },
        ],
      });
      const target = await account();
      const res = await start(
        { accountNumber: target.number, amount: M(60) },
        'deposit-twice',
      ).expect(202);
      expect(res.body.status).toBe('FAILED');
      expect(await balance(target.accountId)).toBe(M(60));
    });
  });

  describe('the allowance the start form asks for', () => {
    it('TC-WF-211 is what is left today, never below zero', async () => {
      const target = await account();
      await start({ accountNumber: target.number, amount: M(150), approver: checker.id }).expect(
        202,
      );
      expect(await remaining(target.number)).toEqual({ remaining: '0' });
    });

    it('TC-WF-212 is for staff only and takes a well-formed account number', async () => {
      const customer = await app.issuer.token('customer', { sub: randomUUID() });
      await request(app.url)
        .get('/v1/workflow-deposit-allowance?accountNumber=100000000123')
        .auth(customer, { type: 'bearer' })
        .expect(403);
      await request(app.url)
        .get('/v1/workflow-deposit-allowance?accountNumber=12')
        .auth(maker.token, { type: 'bearer' })
        .expect(400);
      for (const token of [
        await app.issuer.token('admin', { sub: randomUUID() }),
        await app.issuer.token('operator', { sub: randomUUID() }),
      ]) {
        await request(app.url)
          .get('/v1/workflow-deposit-allowance?accountNumber=100000000123')
          .auth(token, { type: 'bearer' })
          .expect(403);
      }
    });

    it('TC-WF-213 the startable form marks the approver rule as per account', async () => {
      const res = await request(app.url)
        .get('/v1/workflows/startable')
        .auth(maker.token, { type: 'bearer' })
        .expect(200);
      const form = (res.body as { key: string; fields: { key: string; requiredIf?: unknown }[] }[])
        .find(item => item.key === 'counter-deposit')!
        .fields.find(field => field.key === 'approver')!;
      expect(form.requiredIf).toEqual({
        field: 'amount',
        op: '>',
        value: THRESHOLD.toString(),
        perAccount: true,
      });
    });
  });

  describe('the note of a deposit', () => {
    const history = async (target: { accountId: string; sub: string }) => {
      const token = await app.issuer.token('customer', { sub: target.sub });
      const res = await request(app.url)
        .get(`/v1/accounts/${target.accountId}/transactions`)
        .auth(token, { type: 'bearer' })
        .expect(200);
      return (res.body as { items: { note: string | null }[] }).items.map(item => item.note);
    };

    it('TC-WF-220 goes onto the transfer and shows in the history of the account', async () => {
      const target = await account();
      await start({
        accountNumber: target.number,
        amount: M(5),
        note: '  Tiền bán xe máy  ',
      }).expect(202);
      expect(await history(target)).toEqual(['Tiền bán xe máy']);
    });

    it('TC-WF-221 stays with a deposit a checker approves', async () => {
      const target = await account();
      const waiting = await start({
        accountNumber: target.number,
        amount: M(150),
        approver: checker.id,
        note: 'Sổ tiết kiệm tất toán',
      }).expect(202);
      expect((await approve(waiting.body.instanceId)).body).toEqual({
        instanceStatus: 'COMPLETED',
      });
      expect(await history(target)).toEqual(['Sổ tiết kiệm tất toán']);
    });

    it('TC-WF-222 no note stores no note', async () => {
      const target = await account();
      await deposit(target.number, M(5));
      expect(await history(target)).toEqual([null]);
      expect(
        await q(
          `SELECT 1 FROM donation_notes n JOIN transfers t ON t.id = n.transfer_id
            WHERE t.to_account_id = $1`,
          [target.accountId],
        ),
      ).toEqual([]);
    });

    it('TC-WF-223 a note longer than a transfer description is refused at the start', async () => {
      const target = await account();
      const res = await start({
        accountNumber: target.number,
        amount: M(5),
        note: 'a'.repeat(141),
      }).expect(422);
      expect(res.body.issues).toEqual([{ field: 'note', code: 'TOO_LONG' }]);
      await start({ accountNumber: target.number, amount: M(5), note: 'a'.repeat(140) }).expect(
        202,
      );
    });

    it('TC-WF-224 a run started before the limit existed, with a longer note, still completes', async () => {
      const target = await account();
      const waiting = await start({
        accountNumber: target.number,
        amount: M(150),
        approver: checker.id,
      }).expect(202);
      await q(
        `UPDATE workflow_instances SET input = input || jsonb_build_object('note', $2::text) WHERE id = $1`,
        [waiting.body.instanceId, 'b'.repeat(180)],
      );
      expect((await approve(waiting.body.instanceId)).body).toEqual({
        instanceStatus: 'COMPLETED',
      });
      expect(await history(target)).toEqual(['b'.repeat(140)]);
    });
  });
});
