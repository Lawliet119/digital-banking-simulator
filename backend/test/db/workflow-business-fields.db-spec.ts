import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { cashOf, startWithFiles } from '../support/counter-deposit';

const THRESHOLD = 100_000_000n;
const CCCD = '079203004567';
const MASKED = '••••••••4567';

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
}
type Input = Record<string, string>;

/**
 * What the three planted workflows ask for beyond the money itself: who paid in and with what, why an
 * account is locked, who the new employee is, and what the checker sees before deciding.
 */
describe('Business fields of the planted workflows', () => {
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
  const documentsFor = (key: string, input: Input): string[] => {
    if (key === 'counter-deposit') return ['depositSlip', 'fundsDocument'];
    if (input.reason === 'police_request') return ['policeFile'];
    return [];
  };
  const start = (key: string, input: Input, idem: string = randomUUID(), token = maker.token) =>
    startWithFiles(app.url, token, documentsFor(key, input), files =>
      request(app.url)
        .post(`/v1/workflows/${key}/start`)
        .auth(token, { type: 'bearer' })
        .set('Idempotency-Key', idem)
        .send({ input: { ...files, ...input } }),
    );
  const get = (who: Person, path: string) =>
    request(app.url).get(path).auth(who.token, { type: 'bearer' });
  const account = async () => {
    const target = await seedDepositTarget(db.runner);
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      target.accountId,
    ])) as { n: string }[];
    return { ...target, number: n };
  };
  const cash = (number: string, amount: string, extra: Input = {}): Input => ({
    accountNumber: number,
    amount,
    cashCount: cashOf(amount),
    payerName: 'Lê Văn Nộp',
    payerIdNumber: CCCD,
    ...extra,
  });
  const big = (number: string): Input =>
    cash(number, '150000000', { approver: checker.id, fundsSource: 'savings' });
  const lock = (number: string, extra: Input): Input => ({
    accountNumber: number,
    checker: checker.id,
    ...extra,
  });
  const taskOf = async (instanceId: string) =>
    (
      (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [instanceId])) as {
        id: string;
      }[]
    )[0].id;
  const decide = (taskId: string, decision: 'approved' | 'rejected', note?: string) =>
    request(app.url)
      .post(`/v1/workflow-tasks/${taskId}/decide`)
      .auth(checker.token, { type: 'bearer' })
      .send({ decision, ...(note ? { note } : {}) });
  /** A fraud flag on a small transfer into the account: the transfer id is the flag's id. */
  const flagOn = async (target: { accountId: string; number: string }) => {
    const sender = await account();
    await start('counter-deposit', cash(sender.number, '1000')).expect(202);
    const token = await app.issuer.token('customer', { sub: sender.sub });
    const sent = await request(app.url)
      .post('/v1/transfers')
      .auth(token, { type: 'bearer' })
      .set('Idempotency-Key', randomUUID())
      .send({ fromAccountId: sender.accountId, toAccountId: target.accountId, amount: '1000' })
      .expect(201);
    const id = (sent.body as { transferId: string }).transferId;
    await q(
      `WITH d AS (
         INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
         VALUES ($1, gen_random_uuid(), 1, 80, '{}'::jsonb) RETURNING transfer_id),
       f AS (
         INSERT INTO fraud_flags (transfer_id, score, risk_level, rule_set_version)
         SELECT transfer_id, 80, 'HIGH', 1 FROM d RETURNING transfer_id)
       INSERT INTO fraud_rule_hits (transfer_id, rule_id, weight, explanation)
       SELECT transfer_id, 'R1', 80, 'fixture' FROM f`,
      [id],
    );
    return id;
  };
  const alertOn = async (accountId: string) => {
    const [{ id }] = (await q(
      `INSERT INTO graph_alerts (pattern, accounts, transfer_ids, score)
       VALUES ('PASS_THROUGH', ARRAY[$1::uuid, gen_random_uuid()], ARRAY[gen_random_uuid()], 90)
       RETURNING id::text AS id`,
      [accountId],
    )) as { id: string }[];
    return id;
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

  describe('counter deposit', () => {
    it('TC-WF-300 always asks who paid in: name and citizen id', async () => {
      const target = await account();
      const res = await start('counter-deposit', {
        accountNumber: target.number,
        amount: '5000000',
        cashCount: '500000:10',
      }).expect(422);
      expect(res.body.issues).toEqual([
        { field: 'payerName', code: 'REQUIRED' },
        { field: 'payerIdNumber', code: 'REQUIRED' },
      ]);
    });

    it('TC-WF-301 a citizen id is twelve digits, and a refused one is not echoed', async () => {
      const target = await account();
      for (const bad of ['07920300456', '0792030045678', '07920300456a']) {
        const res = await start(
          'counter-deposit',
          cash(target.number, '5000000', { payerIdNumber: bad }),
        ).expect(422);
        expect(res.body.issues).toEqual([{ field: 'payerIdNumber', code: 'INVALID_ID_NUMBER' }]);
        expect(res.text).not.toContain(bad);
      }
    });

    it('TC-WF-302 asks for the source of funds only when the deposit needs a checker', async () => {
      const target = await account();
      await start('counter-deposit', cash(target.number, '5000000')).expect(202);
      const res = await start(
        'counter-deposit',
        cash(target.number, '150000000', { approver: checker.id }),
      ).expect(422);
      expect(res.body.issues).toEqual([{ field: 'fundsSource', code: 'REQUIRED' }]);
      const invented = await start('counter-deposit', {
        ...big(target.number),
        fundsSource: 'lottery',
      }).expect(422);
      expect(invented.body.issues).toEqual([{ field: 'fundsSource', code: 'INVALID_OPTION' }]);
      const ok = await start('counter-deposit', big(target.number)).expect(202);
      expect(ok.body.status).toBe('WAITING');
    });
  });

  describe('the citizen id', () => {
    const everywhere = async () =>
      JSON.stringify([
        await q('SELECT input, context FROM workflow_instances'),
        await q('SELECT * FROM workflow_tasks'),
        await q('SELECT * FROM workflow_steps'),
        await q('SELECT * FROM audit_log'),
        await q('SELECT * FROM outbox_events'),
        await q('SELECT * FROM donation_notes'),
        await q('SELECT * FROM idempotency_keys'),
        await q(
          `SELECT encode(dek, 'escape') AS dek, encode(data, 'escape') AS data FROM workflow_instance_secrets`,
        ),
      ]);

    it('TC-WF-303 is stored sealed: no table holds it in the clear, events and audit included', async () => {
      const target = await account();
      const res = await start('counter-deposit', cash(target.number, '6000000')).expect(202);
      expect(res.body.status).toBe('COMPLETED');
      expect(await everywhere()).not.toContain(CCCD);
      expect(
        await q(`SELECT input->>'payerIdNumber' AS v FROM workflow_instances WHERE id = $1`, [
          res.body.instanceId,
        ]),
      ).toEqual([{ v: MASKED }]);
      expect(
        await q('SELECT count(*)::int AS n FROM workflow_instance_secrets WHERE instance_id = $1', [
          res.body.instanceId,
        ]),
      ).toEqual([{ n: 1 }]);
    });

    it('TC-WF-304 is shown whole only to the checker whose open task it is', async () => {
      const target = await account();
      const res = await start('counter-deposit', big(target.number)).expect(202);
      const taskId = await taskOf(res.body.instanceId);
      const value = (body: { fields: { key: string; value: string }[] }) =>
        body.fields.find(field => field.key === 'payerIdNumber')?.value;

      expect(value((await get(checker, `/v1/workflow-tasks/${taskId}`).expect(200)).body)).toBe(
        CCCD,
      );
      expect(value((await get(maker, `/v1/workflow-tasks/${taskId}`).expect(200)).body)).toBe(
        MASKED,
      );
      for (const who of [maker, checker]) {
        const run = await get(who, `/v1/workflow-instances/${res.body.instanceId}`).expect(200);
        expect(value(run.body)).toBe(MASKED);
      }
      await decide(taskId, 'rejected').expect(200);
      expect(value((await get(checker, `/v1/workflow-tasks/${taskId}`).expect(200)).body)).toBe(
        MASKED,
      );
    });

    it('TC-WF-305 a retry is the same run; the same key with another id of the same last digits is not', async () => {
      const target = await account();
      const idem = randomUUID();
      const input = cash(target.number, '7000000');
      const first = await start('counter-deposit', input, idem).expect(202);
      const again = await start('counter-deposit', input, idem).expect(202);
      expect(again.body.instanceId).toBe(first.body.instanceId);
      const other = await start(
        'counter-deposit',
        { ...input, payerIdNumber: '001099994567' },
        idem,
      ).expect(422);
      expect(other.body.errorCode).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('TC-WF-306 the sealed row cannot be changed or removed', async () => {
      await expect(q(`UPDATE workflow_instance_secrets SET data = '\\x00'`)).rejects.toThrow();
      await expect(q('DELETE FROM workflow_instance_secrets')).rejects.toThrow();
    });
  });

  describe('locking an account', () => {
    it('TC-WF-310 a reason from the list is required', async () => {
      const target = await account();
      const none = await start('fraud-review', lock(target.number, {})).expect(422);
      expect(none.body.issues).toEqual([{ field: 'reason', code: 'REQUIRED' }]);
      const invented = await start('fraud-review', lock(target.number, { reason: 'vibes' })).expect(
        422,
      );
      expect(invented.body.issues).toEqual([{ field: 'reason', code: 'INVALID_OPTION' }]);
      const ok = await start('fraud-review', lock(target.number, { reason: 'other' })).expect(202);
      expect(ok.body.status).toBe('WAITING');
    });

    it('TC-WF-311 a police request carries the number of the official letter', async () => {
      const target = await account();
      const res = await start(
        'fraud-review',
        lock(target.number, { reason: 'police_request' }),
      ).expect(422);
      expect(res.body.issues).toEqual([{ field: 'policeRef', code: 'REQUIRED' }]);
      await start(
        'fraud-review',
        lock(target.number, { reason: 'police_request', policeRef: '123/CV-CA' }),
      ).expect(202);
    });

    it('TC-WF-312 a fraud flag as the reason names a flag of this account', async () => {
      const target = await account();
      const other = await account();
      const mine = await flagOn(target);
      const theirs = await flagOn(other);
      const none = await start(
        'fraud-review',
        lock(target.number, { reason: 'fraud_flag' }),
      ).expect(422);
      expect(none.body.issues).toEqual([{ field: 'fraudFlag', code: 'REQUIRED' }]);
      for (const bad of [theirs, randomUUID(), 'not-an-id']) {
        const res = await start(
          'fraud-review',
          lock(target.number, { reason: 'fraud_flag', fraudFlag: bad }),
        ).expect(422);
        expect(res.body.issues).toEqual([{ field: 'fraudFlag', code: 'INVALID_REFERENCE' }]);
      }
      await start(
        'fraud-review',
        lock(target.number, { reason: 'fraud_flag', fraudFlag: mine }),
      ).expect(202);
    });

    it('TC-WF-313 money laundering as the reason names an alert this account is in', async () => {
      const target = await account();
      const mine = await alertOn(target.accountId);
      const theirs = await alertOn((await account()).accountId);
      const none = await start('fraud-review', lock(target.number, { reason: 'aml' })).expect(422);
      expect(none.body.issues).toEqual([{ field: 'graphAlert', code: 'REQUIRED' }]);
      for (const bad of [theirs, '999999999', 'abc', '99999999999999999999']) {
        const res = await start(
          'fraud-review',
          lock(target.number, { reason: 'aml', graphAlert: bad }),
        ).expect(422);
        expect(res.body.issues).toEqual([{ field: 'graphAlert', code: 'INVALID_REFERENCE' }]);
      }
      await start('fraud-review', lock(target.number, { reason: 'aml', graphAlert: mine })).expect(
        202,
      );
    });

    it('TC-WF-314 the customer is told the account is under review and nothing about why (BR-13)', async () => {
      const target = await account();
      await start(
        'fraud-review',
        lock(target.number, { reason: 'police_request', policeRef: '987/CV-BI-MAT' }),
      ).expect(202);
      // The lock revoked the sessions issued up to this second.
      await new Promise(resolve => setTimeout(resolve, 1100));
      const token = await app.issuer.token('customer', {
        sub: target.sub,
        iat: Math.floor(Date.now() / 1000),
      });
      const res = await request(app.url)
        .get('/v1/customers/me')
        .auth(token, { type: 'bearer' })
        .expect(403);
      expect(res.body.errorCode).toBe('ACCOUNT_SUSPENDED');
      expect(res.text).not.toContain('police');
      expect(res.text).not.toContain('987/CV-BI-MAT');
      // Nor does anything the lock sends towards the customer or other services.
      const outward = JSON.stringify([
        await q('SELECT * FROM outbox_events'),
        await q('SELECT * FROM notification_log'),
        await q('SELECT * FROM audit_log'),
      ]);
      expect(outward).not.toContain('police_request');
      expect(outward).not.toContain('987/CV-BI-MAT');
    });

    it('TC-WF-315 "Khóa thật" needs a note; "Bỏ khóa" does not', async () => {
      const one = await account();
      const locked = await start('fraud-review', lock(one.number, { reason: 'other' })).expect(202);
      const taskId = await taskOf(locked.body.instanceId);
      const detail = await get(checker, `/v1/workflow-tasks/${taskId}`).expect(200);
      expect(detail.body).toMatchObject({ requireNote: false, requireApproveNote: true });

      const bare = await decide(taskId, 'approved').expect(422);
      expect(bare.body.issues).toEqual([{ field: 'note', code: 'REQUIRED' }]);
      await decide(taskId, 'approved', '   ').expect(422);
      expect((await decide(taskId, 'approved', 'Đã đối chiếu sao kê').expect(200)).body).toEqual({
        instanceStatus: 'COMPLETED',
      });

      const two = await account();
      const second = await start('fraud-review', lock(two.number, { reason: 'other' })).expect(202);
      expect(
        (await decide(await taskOf(second.body.instanceId), 'rejected').expect(200)).body,
      ).toEqual({ instanceStatus: 'REJECTED' });
    });
  });

  describe('a new employee', () => {
    const admin = () => app.issuer.token('admin', { sub: randomUUID() });
    const staff = (email: string, code: string): Input => ({
      email,
      role: 'auditor',
      fullName: 'Phạm Thị Kiểm',
      employeeCode: code,
      branch: 'Hà Nội',
    });

    it('TC-WF-320 has a name, an employee code and a branch', async () => {
      const token = await admin();
      const res = await start(
        'create-staff',
        { email: 'thieu@dbs.local', role: 'auditor' },
        randomUUID(),
        token,
      ).expect(422);
      expect(res.body.issues).toEqual([
        { field: 'fullName', code: 'REQUIRED' },
        { field: 'employeeCode', code: 'REQUIRED' },
        { field: 'branch', code: 'REQUIRED' },
      ]);
      const ok = await start(
        'create-staff',
        staff('du@dbs.local', 'NV-001'),
        randomUUID(),
        token,
      ).expect(202);
      expect(ok.body.status).toBe('COMPLETED');
      expect(
        await q(
          `SELECT full_name AS "fullName", employee_code AS "employeeCode", branch
             FROM staff_directory WHERE email = 'du@dbs.local'`,
        ),
      ).toEqual([{ fullName: 'Phạm Thị Kiểm', employeeCode: 'NV-001', branch: 'Hà Nội' }]);
    });

    it('TC-WF-321 an employee code belongs to one person, whatever the case', async () => {
      const token = await admin();
      await start('create-staff', staff('a1@dbs.local', 'NV-777'), randomUUID(), token).expect(202);
      const res = await start(
        'create-staff',
        staff('a2@dbs.local', 'nv-777'),
        randomUUID(),
        token,
      ).expect(202);
      expect(res.body.status).toBe('FAILED');
      expect(await q(`SELECT 1 FROM staff_directory WHERE email = 'a2@dbs.local'`)).toEqual([]);
    });
  });

  describe('what the form and the checker see of the account', () => {
    it('TC-WF-330 the holder of a typed account number, masked, with its flags and alerts', async () => {
      const target = await account();
      const flag = await flagOn(target);
      const alert = await alertOn(target.accountId);
      const res = await get(
        maker,
        `/v1/workflow-account-context?accountNumber=${target.number}`,
      ).expect(200);
      expect(res.body).toEqual({
        ownerName: 'Nguyễn ••• Anh',
        fraudFlags: [
          { id: flag, riskLevel: 'HIGH', status: 'OPEN', createdAt: expect.any(String) },
        ],
        graphAlerts: [
          { id: alert, pattern: 'PASS_THROUGH', status: 'OPEN', detectedAt: expect.any(String) },
        ],
      });
      expect(res.text).not.toContain('Minh');
    });

    it('TC-WF-331 an unknown number answers empty; a customer gets nothing', async () => {
      expect(
        (await get(maker, '/v1/workflow-account-context?accountNumber=999999999999').expect(200))
          .body,
      ).toEqual({ ownerName: null, fraudFlags: [], graphAlerts: [] });
      const customer = await app.issuer.token('customer', { sub: randomUUID() });
      await request(app.url)
        .get('/v1/workflow-account-context?accountNumber=999999999999')
        .auth(customer, { type: 'bearer' })
        .expect(403);
      await get(maker, '/v1/workflow-account-context?accountNumber=1').expect(400);
    });

    it('TC-WF-333 is for registered operators, and each look at an account leaves an audit record', async () => {
      const target = await account();
      const path = `/v1/workflow-account-context?accountNumber=${target.number}`;
      for (const token of [
        await app.issuer.token('admin', { sub: randomUUID() }),
        await app.issuer.token('operator', { sub: randomUUID() }),
      ]) {
        await request(app.url).get(path).auth(token, { type: 'bearer' }).expect(403);
      }
      const res = await get(maker, path).expect(200);
      expect(
        await q(
          `SELECT actor_user_id, action, outcome, target_id FROM audit_log WHERE correlation_id = $1`,
          [res.headers['x-correlation-id']],
        ),
      ).toEqual([
        {
          actor_user_id: maker.id,
          action: 'workflow.account_context.read',
          outcome: 'SUCCESS',
          target_id: target.accountId,
        },
      ]);
    });

    it('TC-WF-332 the checker sees balance, recent movements, flags and alerts while the task is open', async () => {
      const target = await account();
      await start('counter-deposit', cash(target.number, '2500000', { note: 'Tiền hàng' })).expect(
        202,
      );
      const flag = await flagOn(target);
      const alert = await alertOn(target.accountId);
      const res = await start('counter-deposit', big(target.number)).expect(202);
      const taskId = await taskOf(res.body.instanceId);

      const detail = await get(checker, `/v1/workflow-tasks/${taskId}`).expect(200);
      expect(detail.body.review).toEqual({
        balance: '2501000',
        transactions: [
          {
            type: 'TRANSFER',
            direction: 'CREDIT',
            amount: '1000',
            note: null,
            createdAt: expect.any(String),
          },
          {
            type: 'DEPOSIT',
            direction: 'CREDIT',
            amount: '2500000',
            note: 'Tiền hàng',
            createdAt: expect.any(String),
          },
        ],
        fraudFlags: [
          { id: flag, riskLevel: 'HIGH', status: 'OPEN', createdAt: expect.any(String) },
        ],
        graphAlerts: [
          { id: alert, pattern: 'PASS_THROUGH', status: 'OPEN', detectedAt: expect.any(String) },
        ],
      });

      expect((await get(maker, `/v1/workflow-tasks/${taskId}`).expect(200)).body.review).toBeNull();
      await decide(taskId, 'rejected').expect(200);
      expect(
        (await get(checker, `/v1/workflow-tasks/${taskId}`).expect(200)).body.review,
      ).toBeNull();
    });
  });
});
