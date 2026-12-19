import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { registerMaker, startCounterDeposit } from '../support/counter-deposit';
import { checkLedgerInvariants } from '../support/invariants';

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
  email: string;
}
type Input = Record<string, string>;
interface Customer {
  token: string;
  userId: string;
  accountId: string;
}
interface Dispute {
  canOpen: boolean;
  status: string;
  reply: string | null;
}

/**
 * A customer asks to have a transfer looked into (ADR-28): the sender only, one request at a time, a
 * maker investigates, a checker concludes, the customer reads the reply, and no money moves.
 */
describe('Workflow dispute', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let sender: Customer;
  let recipient: Customer;
  let maker: Person;
  const people = new Map<string, Person>();
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (kind: Kind): Promise<Person> => {
    const sub = randomUUID();
    const token = await app.issuer.token('operator', { sub });
    await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
    const [{ id }] = (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as {
      id: string;
    }[];
    const email = `a-${kind}-${sub.slice(0, 8)}@dbs.local`;
    await q(`INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,'operator',$3)`, [
      id,
      email,
      kind,
    ]);
    const made = { token, id, email };
    people.set(id, made);
    return made;
  };
  const customer = async (): Promise<Customer> => {
    const target = await seedDepositTarget(db.runner);
    const token = await app.issuer.token('customer', { sub: target.sub });
    return { token, userId: target.userId, accountId: target.accountId };
  };
  const get = (token: string, path: string) =>
    request(app.url).get(path).auth(token, { type: 'bearer' });
  const balances = () =>
    q('SELECT id, balance::text AS balance FROM accounts ORDER BY id') as Promise<unknown>;

  /** A completed transfer of 1,000 VND from the sender to the recipient. */
  const transfer = async (): Promise<string> => {
    const res = await request(app.url)
      .post('/v1/transfers')
      .auth(sender.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ fromAccountId: sender.accountId, toAccountId: recipient.accountId, amount: '1000' })
      .expect(201);
    return (res.body as { transferId: string }).transferId;
  };
  const dispute = (
    who: Customer,
    transferId: string,
    body: Input = { reason: 'WRONG_RECIPIENT', description: 'Chuyển nhầm người' },
    key: string = randomUUID(),
  ) =>
    request(app.url)
      .post(`/v1/transfers/${transferId}/dispute`)
      .auth(who.token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send(body);
  const seen = async (transferId: string) =>
    (await get(sender.token, `/v1/transfers/${transferId}/dispute`).expect(200)).body as Dispute;

  const openTask = async (transferId: string) => {
    const [row] = (await q(
      `SELECT t.id, t.node_id AS "nodeId", t.assignee_id AS "assigneeId" FROM workflow_tasks t
         JOIN workflow_instances i ON i.id = t.instance_id
        WHERE i.input ->> 'transferId' = $1 AND t.status = 'OPEN'`,
      [transferId],
    )) as { id: string; nodeId: string; assigneeId: string }[];
    return { ...row, holder: people.get(row.assigneeId) as Person };
  };
  const decide = (
    who: Person,
    taskId: string,
    decision: 'approved' | 'rejected',
    body: { input?: Input; note?: string } = {},
  ) =>
    request(app.url)
      .post(`/v1/workflow-tasks/${taskId}/decide`)
      .auth(who.token, { type: 'bearer' })
      .send({ decision, ...body });
  /** Completes the open step of the dispute, which must be the node expected. */
  const step = async (
    transferId: string,
    nodeId: string,
    decision: 'approved' | 'rejected',
    body: { input?: Input; note?: string } = {},
  ) => {
    const task = await openTask(transferId);
    expect(task.nodeId).toBe(nodeId);
    await decide(task.holder, task.id, decision, body).expect(200);
  };
  const FINDINGS = { input: { findings: 'Đã đối chiếu sổ phụ', proposal: 'Liên hệ người nhận' } };

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { workflow: true });
    sender = await customer();
    recipient = await customer();
    // Sorted after `a-…`, so the steps of a dispute go to the maker and checker below.
    // It is a maker too, so it may be given steps once the other one holds more open work.
    const depositor = `zz-depositor-${randomUUID().slice(0, 8)}`;
    const depositorToken = await app.issuer.token('operator', { sub: depositor });
    const { id: depositorId } = await registerMaker(q, depositor);
    people.set(depositorId, {
      token: depositorToken,
      id: depositorId,
      email: `${depositor}@dbs.local`,
    });
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      sender.accountId,
    ])) as { n: string }[];
    await startCounterDeposit(app.url, depositorToken, n, '100000').expect(202);
    maker = await person('maker');
    await person('checker');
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

  it('TC-DS-10 only the sender sees or asks; the recipient and strangers get the same 404', async () => {
    const id = await transfer();
    expect(await seen(id)).toMatchObject({ canOpen: true, status: 'NONE', reply: null });

    const stranger = await customer();
    const denied = () =>
      q(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE action='transfer.read' AND outcome='DENIED' AND target_id=$1`,
        [id],
      );
    await get(recipient.token, `/v1/transfers/${id}/dispute`).expect(404);
    expect(await denied()).toEqual([{ n: 0 }]);
    await get(stranger.token, `/v1/transfers/${id}/dispute`).expect(404);
    expect(await denied()).toEqual([{ n: 1 }]);

    await dispute(recipient, id).expect(404);
    await dispute(stranger, id).expect(404);
    expect(
      await q(`SELECT 1 FROM workflow_instances WHERE input ->> 'transferId' = $1`, [id]),
    ).toEqual([]);
  });

  it('TC-DS-11 one request at a time, and a retry with the same key is the same request', async () => {
    const id = await transfer();
    const key = randomUUID();
    const body = { reason: 'OTHER', description: 'Cần kiểm tra' };
    await dispute(sender, id, body, key).expect(202);
    const again = await dispute(sender, id, body, key).expect(202);
    expect(again.body).toMatchObject({ status: 'OPEN', canOpen: false });
    const second = await dispute(sender, id, body).expect(409);
    expect(second.body).toMatchObject({ errorCode: 'DISPUTE_ALREADY_OPEN' });

    // Two requests sent together: one is heard.
    const other = await transfer();
    const both = await Promise.all([dispute(sender, other, body), dispute(sender, other, body)]);
    expect(both.map(res => res.status).sort()).toEqual([202, 409]);
  });

  it('TC-DS-12 refuses a transfer that did not complete, and a malformed request', async () => {
    const rejected = await request(app.url)
      .post('/v1/transfers')
      .auth(sender.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        fromAccountId: sender.accountId,
        toAccountId: recipient.accountId,
        amount: '40000000',
      })
      .expect(422);
    const { transferId } = rejected.body as { transferId: string };
    const res = await dispute(sender, transferId).expect(422);
    expect(res.body).toMatchObject({ errorCode: 'DISPUTE_NOT_ELIGIBLE' });
    expect(await seen(transferId)).toMatchObject({ canOpen: false, status: 'NONE' });
    await dispute(sender, await transfer(), { reason: 'NOPE', description: 'x' }).expect(400);
  });

  it('TC-DS-13 the whole way: investigate and contact, returned once, concluded, answered', async () => {
    const id = await transfer();
    const before = await balances();
    await dispute(sender, id).expect(202);

    const first = await openTask(id);
    // A maker's step cannot be turned down: a complaint is never closed without an answer.
    const refused = await decide(first.holder, first.id, 'rejected').expect(422);
    expect(refused.body).toMatchObject({ errorCode: 'WORKFLOW_INPUT_INVALID' });

    // What the recipient said is asked for in the same step.
    const unasked = await decide(first.holder, first.id, 'approved', FINDINGS).expect(422);
    expect(unasked.body).toMatchObject({ errorCode: 'WORKFLOW_INPUT_INVALID' });
    await step(id, 'investigate', 'approved', {
      input: { ...FINDINGS.input, contactResult: 'REFUSED' },
    });
    await step(id, 'conclude', 'rejected', { note: 'Thiếu sao kê' });

    // The maker is told what the checker said.
    const redo = await openTask(id);
    const shown = (await get(redo.holder.token, `/v1/workflow-tasks/${redo.id}`).expect(200))
      .body as {
      canReject: boolean;
      transfer: { amount: string; recipientName: string };
      history: {
        title: string;
        answer: string;
        note: string | null;
        fields: { key: string; section?: string }[];
      }[];
      progress: { nodeId: string; state: string }[];
    };
    expect(shown.history[0].fields.map(field => field.key)).toEqual([
      'findings',
      'proposal',
      'contactResult',
    ]);
    expect(shown.progress.map(one => `${one.nodeId}:${one.state}`)).toEqual([
      'start:done',
      'investigate:done',
      'conclude:done',
      'investigate2:current',
      'conclude2:pending',
      'reply:pending',
      'done:pending',
    ]);
    expect(shown.canReject).toBe(false);
    expect(shown.transfer).toMatchObject({ amount: '1000', recipientName: 'Nguyễn ••• Anh' });
    expect(shown.history.at(-1)).toMatchObject({
      title: 'Kết luận',
      answer: 'Trả lại',
      note: 'Thiếu sao kê',
    });
    expect(
      await q(
        `SELECT count(*)::int AS n FROM audit_log
          WHERE action='workflow.transfer.read' AND actor_user_id=$1 AND target_id=$2`,
        [redo.holder.id, id],
      ),
    ).toEqual([{ n: 1 }]);
    expect(await seen(id)).toMatchObject({ status: 'OPEN', reply: null });

    await step(id, 'investigate2', 'approved', {
      input: { findings2: 'Đã có sao kê', proposal2: 'Trả lời khách' },
    });
    // A second refusal still ends in an answer.
    await step(id, 'conclude2', 'rejected', { note: 'Vẫn chưa đủ' });
    await step(id, 'reply', 'approved', { input: { reply: 'Người nhận chưa đồng ý hoàn trả' } });

    const answered = await get(sender.token, `/v1/transfers/${id}/dispute`).expect(200);
    expect(answered.body).toMatchObject({
      status: 'ANSWERED',
      canOpen: true,
      reply: 'Người nhận chưa đồng ý hoàn trả',
    });
    const text = JSON.stringify(answered.body);
    const staffEmails = [...people.values()].map(one => one.email);
    for (const hidden of ['Thiếu sao kê', 'đối chiếu', ...staffEmails]) {
      expect(text).not.toContain(hidden);
    }
    expect(await balances()).toEqual(before);
  });

  it('TC-DS-14 money not received asks nothing about the recipient', async () => {
    const id = await transfer();
    await dispute(sender, id, { reason: 'NOT_RECEIVED', description: 'Chưa nhận' }).expect(202);
    await step(id, 'investigate', 'approved', FINDINGS);
    await step(id, 'conclude', 'approved', { note: 'Đúng' });
    await step(id, 'reply', 'approved', { input: { reply: 'Tiền đã vào tài khoản người nhận' } });
    expect(await seen(id)).toMatchObject({ status: 'ANSWERED' });
  });

  it('TC-DS-15 a customer reaches no staff route, and staff cannot start the dispute', async () => {
    for (const path of [
      '/v1/workflows/startable',
      '/v1/workflow-tasks',
      '/v1/workflow-instances',
    ]) {
      await get(sender.token, path).expect(403);
    }
    await request(app.url)
      .post('/v1/workflows/dispute/start')
      .auth(sender.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ input: {} })
      .expect(403);
    const res = await request(app.url)
      .post('/v1/workflows/dispute/start')
      .auth(maker.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ input: {} })
      .expect(403);
    expect(res.body).toMatchObject({ errorCode: 'WORKFLOW_NOT_STARTABLE' });
    const list = (await get(maker.token, '/v1/workflows/startable').expect(200)).body as {
      key: string;
    }[];
    expect(list.map(item => item.key)).not.toContain('dispute');
  });

  it('TC-DS-17 a suspended customer can neither see nor ask', async () => {
    const locked = await seedDepositTarget(db.runner, 'LOCKED');
    const who: Customer = {
      token: await app.issuer.token('customer', { sub: locked.sub }),
      userId: locked.userId,
      accountId: locked.accountId,
    };
    const transferId = randomUUID();
    for (const req of [
      get(who.token, `/v1/transfers/${transferId}/dispute`),
      dispute(who, transferId),
    ]) {
      const res = await req.expect(403);
      expect(res.body).toMatchObject({ errorCode: 'ACCOUNT_SUSPENDED' });
    }
  });

  it('TC-DS-16 an attachment is the sender’s own upload', async () => {
    const upload = (who: Customer) =>
      request(app.url)
        .post('/v1/dispute-files')
        .auth(who.token, { type: 'bearer' })
        .attach('file', Buffer.from('%PDF-1.4\ntest\n%%EOF'), 'sao-ke.pdf')
        .expect(201)
        .then(res => (res.body as { id: string }).id);
    const id = await transfer();
    const foreign = await upload(recipient);
    const body = { reason: 'WRONG_AMOUNT', description: 'Sai số tiền' };
    const res = await dispute(sender, id, { ...body, attachment: foreign }).expect(422);
    expect(res.body).toMatchObject({ errorCode: 'WORKFLOW_INPUT_INVALID' });
    await dispute(sender, id, { ...body, attachment: await upload(sender) }).expect(202);
    expect((await openTask(id)).nodeId).toBe('investigate');
  });
});

/** Reverts migrations, newest first, up to and including the named one. */
async function undoThrough(db: Awaited<ReturnType<typeof createTempDatabase>>, name: string) {
  for (;;) {
    const [last] = (await db.runner.query(
      'SELECT name FROM migrations ORDER BY id DESC LIMIT 1',
    )) as { name: string }[];
    await migrate(db.url, 'undoLast');
    if (last.name === name) return;
  }
}

/** A run of `dispute` waiting on one of its versions, made by a user of its own. */
async function pinRun(db: Awaited<ReturnType<typeof createTempDatabase>>, version: number) {
  const [{ id }] = (await db.runner.query(
    'INSERT INTO users (cognito_sub) VALUES ($1) RETURNING id',
    [randomUUID()],
  )) as { id: string }[];
  await db.runner.query(
    `INSERT INTO workflow_instances (version_id, started_by, status, idempotency_key)
     SELECT v.id, $1, 'WAITING', 'k' FROM workflow_versions v
       JOIN workflow_definitions d ON d.id = v.definition_id
      WHERE d.key = 'dispute' AND v.version = $2`,
    [id, version],
  );
}

describe('migration 1795000059000: the dispute workflow', () => {
  it('TC-DS-30 reverts cleanly with no run, and refuses once a customer has asked', async () => {
    const db = await createTempDatabase();
    const planted = () =>
      db.runner.query(`SELECT count(*)::int AS n FROM workflow_definitions WHERE key='dispute'`);
    const undo = () => undoThrough(db, 'AddTransferDispute1795000059000');
    try {
      await migrate(db.url);
      await undo();
      expect(await planted()).toEqual([{ n: 0 }]);
      await migrate(db.url);
      expect(await planted()).toEqual([{ n: 1 }]);
      await pinRun(db, 1);
      await expect(undo()).rejects.toThrow(/Refusing to remove the dispute workflow/);
      expect(await planted()).toEqual([{ n: 1 }]);
    } finally {
      await db.drop();
    }
  });
});

describe('migration 1795000060000: the one-step dispute', () => {
  it('TC-DS-31 goes back to the two-step version, and refuses once a run is pinned to the new one', async () => {
    const db = await createTempDatabase();
    const versions = () =>
      db.runner.query(
        `SELECT v.version, v.status FROM workflow_versions v
           JOIN workflow_definitions d ON d.id = v.definition_id
          WHERE d.key = 'dispute' ORDER BY v.version`,
      );
    const undo = () => undoThrough(db, 'PublishDisputeOneStep1795000060000');
    const oneStep = [
      { version: 1, status: 'inactive' },
      { version: 2, status: 'published' },
    ];
    try {
      await migrate(db.url);
      await undo();
      expect(await versions()).toEqual([{ version: 1, status: 'published' }]);
      await migrate(db.url);
      expect(await versions()).toEqual(oneStep);
      await pinRun(db, 2);
      await expect(undo()).rejects.toThrow(/Refusing to remove a version of dispute/);
      expect(await versions()).toEqual(oneStep);
    } finally {
      await db.drop();
    }
  });
});
