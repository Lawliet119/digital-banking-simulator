import { randomUUID } from 'node:crypto';
import request from 'supertest';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { PAYER, uploadPdf } from '../support/counter-deposit';

const THRESHOLD = 100_000_000n;
const BEFORE = 'AddRiskDecisionsDecidedAtIndex1795000055000';
const PUBLISH = 'PublishCounterDepositCashCount1795000056000';

type Input = Record<string, string>;
interface Person {
  token: string;
  id: string;
}

/** The notes counted at the counter are part of a deposit: they must add up, and nobody rewrites them. */
describe('Cash count of a counter deposit (ADR-25)', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let maker: Person;
  let checker: Person;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (kind: 'maker' | 'checker'): Promise<Person> => {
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
  const account = async () => {
    const target = await seedDepositTarget(db.runner);
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      target.accountId,
    ])) as { n: string }[];
    return { ...target, number: n };
  };
  const documents = async () => ({
    depositSlip: await uploadPdf(app.url, maker.token),
    fundsDocument: await uploadPdf(app.url, maker.token),
  });
  const send = (input: Input, key: string = randomUUID()) =>
    request(app.url)
      .post('/v1/workflows/counter-deposit/start')
      .auth(maker.token, { type: 'bearer' })
      .set('Idempotency-Key', key)
      .send({ input });
  const money = async () =>
    (
      (await q(
        `SELECT (SELECT count(*) FROM transfers)::int AS transfers,
                (SELECT count(*) FROM ledger_entries)::int AS lines,
                (SELECT count(*) FROM workflow_instances)::int AS runs`,
      )) as Record<string, number>[]
    )[0];
  const balance = async (id: string) =>
    ((await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [id])) as { b: string }[])[0]
      .b;
  const taskOf = async (instanceId: string) =>
    (
      (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [instanceId])) as {
        id: string;
      }[]
    )[0].id;
  const approve = (taskId: string) =>
    request(app.url)
      .post(`/v1/workflow-tasks/${taskId}/decide`)
      .auth(checker.token, { type: 'bearer' })
      .send({ decision: 'approved' });
  const large = async (number: string): Promise<Input> => ({
    accountNumber: number,
    amount: '150000000',
    cashCount: '500000:300',
    ...PAYER,
    ...(await documents()),
    approver: checker.id,
  });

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

  it('TC-CC-01 a small deposit posts at once and keeps the canonical count on the run', async () => {
    const target = await account();
    const res = await send({
      accountNumber: target.number,
      amount: '5200000',
      cashCount: '100000:2,500000:10',
      ...PAYER,
      ...(await documents()),
    }).expect(202);
    expect(res.body.status).toBe('COMPLETED');
    expect(await balance(target.accountId)).toBe('5200000');
    const [{ input }] = (await q('SELECT input FROM workflow_instances WHERE id=$1', [
      res.body.instanceId,
    ])) as { input: Input }[];
    expect(input.cashCount).toBe('500000:10,100000:2');
  });

  it('TC-CC-02 a large deposit waits, and the checker reads the count before approving', async () => {
    const target = await account();
    const res = await send(await large(target.number)).expect(202);
    expect(res.body.status).toBe('WAITING');
    const taskId = await taskOf(res.body.instanceId);
    const task = await request(app.url)
      .get(`/v1/workflow-tasks/${taskId}`)
      .auth(checker.token, { type: 'bearer' })
      .expect(200);
    expect(task.body.fields).toContainEqual({
      key: 'cashCount',
      label: 'Bảng kê tiền',
      type: 'cash_count',
      value: '500000:300',
    });
    await approve(taskId).expect(200);
    expect(await balance(target.accountId)).toBe('150000000');
  });

  it.each([
    ['1.000 đ short', '500000:10,100000:1,50000:1,20000:2,5000:1,2000:2', 'CASH_COUNT_MISMATCH'],
    ['not a count', '500000:ten', 'INVALID_CASH_COUNT'],
    ['missing', undefined, 'REQUIRED'],
  ])('TC-CC-03 a count that is %s is 422 and nothing is written', async (_name, cash, code) => {
    const target = await account();
    const before = await money();
    const input: Input = {
      accountNumber: target.number,
      amount: '5200000',
      ...PAYER,
      ...(await documents()),
    };
    if (cash !== undefined) input.cashCount = cash;
    const res = await send(input).expect(422);
    expect(res.body).toMatchObject({
      errorCode: 'WORKFLOW_INPUT_INVALID',
      issues: [{ field: 'cashCount', code }],
    });
    expect(await money()).toEqual(before);
    expect(await balance(target.accountId)).toBe('0');
  });

  it('TC-CC-04 a retry in another order is the same run; another count under the same key is not', async () => {
    const target = await account();
    const key = randomUUID();
    const input = {
      accountNumber: target.number,
      amount: '1000000',
      cashCount: '500000:1,100000:5',
      ...PAYER,
      ...(await documents()),
    };
    const first = await send(input, key).expect(202);
    const again = await send({ ...input, cashCount: '100000:5,500000:1' }, key).expect(202);
    expect(again.body).toEqual(first.body);
    const other = await send({ ...input, cashCount: '500000:2' }, key).expect(422);
    expect(other.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await balance(target.accountId)).toBe('1000000');
  });

  it('TC-CC-05 the application role cannot rewrite the count of a run', async () => {
    await q('SET ROLE dbs_api');
    try {
      await expect(q('UPDATE workflow_instances SET input = input')).rejects.toThrow(
        /permission denied/,
      );
    } finally {
      await q('RESET ROLE');
    }
  });
});

describe('migration 1795000056000: the form that asks for the count', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const published = async () => {
    const [row] = (await q(
      `SELECT v.version, v.graph::text AS graph FROM workflow_versions v
         JOIN workflow_definitions d ON d.id = v.definition_id
        WHERE d.key = 'counter-deposit' AND v.status = 'published'`,
    )) as { version: number; graph: string }[];
    return { version: row.version, asks: row.graph.includes('cash_count') };
  };

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrateThrough(db.url, BEFORE);
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('TC-CC-06 goes up, down and up again', async () => {
    expect(await published()).toEqual({ version: 4, asks: false });
    await migrateThrough(db.url, PUBLISH);
    expect(await published()).toEqual({ version: 5, asks: true });
    await migrate(db.url, 'undoLast');
    expect(await published()).toEqual({ version: 4, asks: false });
    await migrateThrough(db.url, PUBLISH);
    expect(await published()).toEqual({ version: 5, asks: true });
    await migrate(db.url, 'undoLast');
  });

  it('TC-CC-07 a run waiting on the old form is approved after the new one is published', async () => {
    app = await startDepositApp(db.url, {
      workflow: true,
      deposit: { perTx: 2_000_000_000n, approvalThreshold: THRESHOLD },
    });
    const person = async (kind: 'maker' | 'checker') => {
      const sub = randomUUID();
      const token = await app.issuer.token('operator', { sub });
      await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
      const [{ id }] = (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as {
        id: string;
      }[];
      await q(
        `INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,'operator',$3)`,
        [id, `${sub}@dbs.local`, kind],
      );
      return { token, id };
    };
    const maker = await person('maker');
    const checker = await person('checker');
    const target = await seedDepositTarget(db.runner);
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      target.accountId,
    ])) as { n: string }[];
    const res = await request(app.url)
      .post('/v1/workflows/counter-deposit/start')
      .auth(maker.token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({
        input: {
          accountNumber: n,
          amount: '150000000',
          ...PAYER,
          depositSlip: await uploadPdf(app.url, maker.token),
          fundsDocument: await uploadPdf(app.url, maker.token),
          approver: checker.id,
        },
      })
      .expect(202);
    expect(res.body.status).toBe('WAITING');
    await migrateThrough(db.url, PUBLISH);
    const [{ id }] = (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [
      res.body.instanceId,
    ])) as { id: string }[];
    const done = await request(app.url)
      .post(`/v1/workflow-tasks/${id}/decide`)
      .auth(checker.token, { type: 'bearer' })
      .send({ decision: 'approved' })
      .expect(200);
    expect(done.body).toEqual({ instanceStatus: 'COMPLETED' });
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });
});
