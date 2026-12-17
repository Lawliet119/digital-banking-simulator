import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { cashOf } from '../support/counter-deposit';
import { checkLedgerInvariants } from '../support/invariants';

const THRESHOLD = 100_000_000n;
const MAX_BYTES = 5 * 1024 * 1024;
const pdf = (content = 'giấy nộp tiền') => Buffer.from(`%PDF-1.4\n${content}\n%%EOF`, 'utf8');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
}
type Input = Record<string, string>;

/** Files of a workflow run: uploaded first, bound to the run by its start, read only by its people. */
describe('Workflow file attachments', () => {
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
  const upload = (bytes: Buffer, name = 'giay-nop-tien.pdf', token = maker.token) =>
    request(app.url)
      .post('/v1/workflow-files')
      .auth(token, { type: 'bearer' })
      .attach('file', bytes, name);
  const fileId = async (bytes = pdf(), token = maker.token) =>
    ((await upload(bytes, 'tep.pdf', token).expect(201)).body as { id: string }).id;
  const start = (key: string, input: Input, idem: string = randomUUID()) =>
    request(app.url)
      .post(`/v1/workflows/${key}/start`)
      .auth(maker.token, { type: 'bearer' })
      .set('Idempotency-Key', idem)
      .send({ input });
  const get = (who: Person, path: string) =>
    request(app.url).get(path).auth(who.token, { type: 'bearer' });
  const number = async () => {
    const target = await seedDepositTarget(db.runner);
    const [{ n }] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      target.accountId,
    ])) as { n: string }[];
    return n;
  };
  const cash = (accountNumber: string, amount: string, extra: Input = {}): Input => ({
    accountNumber,
    amount,
    cashCount: cashOf(amount),
    payerName: 'Lê Văn Nộp',
    payerIdNumber: '079203004567',
    ...extra,
  });
  const big = (accountNumber: string, extra: Input): Input =>
    cash(accountNumber, '150000000', { approver: checker.id, fundsSource: 'savings', ...extra });
  const taskOf = async (instanceId: string) =>
    (
      (await q('SELECT id FROM workflow_tasks WHERE instance_id=$1', [instanceId])) as {
        id: string;
      }[]
    )[0].id;
  const issuesOf = async (key: string, input: Input): Promise<unknown> =>
    (await start(key, input).expect(422)).body.issues;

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

  describe('uploading', () => {
    it('TC-WF-400 takes a PDF, a PNG and a JPEG, and names the type from the bytes', async () => {
      const doc = await upload(pdf(), 'giấy nộp tiền.pdf').expect(201);
      expect(doc.body).toEqual({
        id: expect.any(String),
        name: 'giấy nộp tiền.pdf',
        contentType: 'application/pdf',
        size: pdf().length,
      });
      expect((await upload(PNG, 'anh.png').expect(201)).body.contentType).toBe('image/png');
      expect((await upload(JPEG, 'anh.jpg').expect(201)).body.contentType).toBe('image/jpeg');
    });

    it('TC-WF-401 refuses anything else, whatever the name says', async () => {
      for (const [bytes, name] of [
        [Buffer.from('<html><script>alert(1)</script>'), 'don.pdf'],
        [Buffer.from('MZ\u0090\u0000'), 'don.png'],
        [Buffer.alloc(0), 'rong.pdf'],
      ] as const) {
        const res = await upload(bytes, name).expect(415);
        expect(res.body.errorCode).toBe('WORKFLOW_FILE_TYPE_NOT_ALLOWED');
      }
    });

    it('TC-WF-405 the name it is offered under ends in what the file is, whatever the uploader called it', async () => {
      const disguised = Buffer.from('%PDF-1.4\n<script>alert(1)</script>');
      for (const [bytes, sent, stored] of [
        [disguised, 'giay-nop-tien.hta', 'giay-nop-tien.hta.pdf'],
        [disguised, 'don.html', 'don.html.pdf'],
        [disguised, 'khong-duoi', 'khong-duoi.pdf'],
        [disguised, 'bien-ban\u202Efdp.exe', 'bien-banfdp.exe.pdf'],
        [disguised, 'Sao kê.PDF', 'Sao kê.PDF'],
        [PNG, 'anh.svg', 'anh.svg.png'],
        [JPEG, 'anh.jpeg', 'anh.jpeg'],
      ] as const) {
        expect((await upload(bytes, sent).expect(201)).body.name).toBe(stored);
      }
    });

    it('TC-WF-402 refuses a file over 5 MB', async () => {
      const exact = Buffer.concat([pdf(), Buffer.alloc(MAX_BYTES - pdf().length)]);
      await upload(exact).expect(201);
      const res = await upload(Buffer.concat([exact, Buffer.alloc(1)])).expect(413);
      expect(res.body.errorCode).toBe('WORKFLOW_FILE_TOO_LARGE');
    });

    it('TC-WF-403 a request without a file is a 400', async () => {
      await request(app.url)
        .post('/v1/workflow-files')
        .auth(maker.token, { type: 'bearer' })
        .expect(400);
    });

    it('TC-WF-404 is for staff who start workflows: not a customer, not an auditor, not anonymous', async () => {
      for (const role of ['customer', 'auditor'] as const) {
        const token = await app.issuer.token(role, { sub: randomUUID() });
        await upload(pdf(), 'x.pdf', token).expect(403);
      }
      await request(app.url).post('/v1/workflow-files').expect(401);
    });
  });

  describe('what each form asks for', () => {
    it('TC-WF-410 a counter deposit always needs the signed slip', async () => {
      expect(await issuesOf('counter-deposit', cash(await number(), '5000000'))).toEqual([
        { field: 'depositSlip', code: 'REQUIRED' },
      ]);
      const res = await start(
        'counter-deposit',
        cash(await number(), '5000000', { depositSlip: await fileId() }),
      ).expect(202);
      expect(res.body.status).toBe('COMPLETED');
    });

    it('TC-WF-411 one that needs a checker also needs the source-of-funds document', async () => {
      const account = await number();
      expect(
        await issuesOf('counter-deposit', big(account, { depositSlip: await fileId() })),
      ).toEqual([{ field: 'fundsDocument', code: 'REQUIRED' }]);
      const res = await start(
        'counter-deposit',
        big(account, { depositSlip: await fileId(), fundsDocument: await fileId() }),
      ).expect(202);
      expect(res.body.status).toBe('WAITING');
    });

    it('TC-WF-412 a lock on a customer report needs the report; on a police request, the letter', async () => {
      const account = await number();
      const lock = (extra: Input): Input => ({
        accountNumber: account,
        checker: checker.id,
        ...extra,
      });
      expect(await issuesOf('fraud-review', lock({ reason: 'customer_report' }))).toEqual([
        { field: 'complaintFile', code: 'REQUIRED' },
      ]);
      expect(
        await issuesOf('fraud-review', lock({ reason: 'police_request', policeRef: '12/CV' })),
      ).toEqual([{ field: 'policeFile', code: 'REQUIRED' }]);
      await start(
        'fraud-review',
        lock({ reason: 'police_request', policeRef: '12/CV', policeFile: await fileId() }),
      ).expect(202);
      await start('fraud-review', {
        accountNumber: await number(),
        checker: checker.id,
        reason: 'other',
      }).expect(202);
    });
  });

  describe('binding a file to a run', () => {
    const invalid = [{ field: 'depositSlip', code: 'INVALID_FILE' }];

    it('TC-WF-420 only a file the starter uploaded', async () => {
      const theirs = await fileId(pdf(), checker.token);
      for (const id of [theirs, randomUUID(), 'not-an-id']) {
        expect(
          await issuesOf('counter-deposit', cash(await number(), '1000', { depositSlip: id })),
        ).toEqual(invalid);
      }
    });

    it('TC-WF-421 and only once: not on a second run, not in two fields of one run', async () => {
      const slip = await fileId();
      await start('counter-deposit', cash(await number(), '1000', { depositSlip: slip })).expect(
        202,
      );
      expect(
        await issuesOf('counter-deposit', cash(await number(), '1000', { depositSlip: slip })),
      ).toEqual(invalid);
      const one = await fileId();
      expect(
        await issuesOf(
          'counter-deposit',
          big(await number(), { depositSlip: one, fundsDocument: one }),
        ),
      ).toEqual([{ field: 'fundsDocument', code: 'INVALID_FILE' }]);
    });

    it('TC-WF-422 two runs racing for one file: one gets it, the other moves no money', async () => {
      const slip = await fileId();
      const [a, b] = [await number(), await number()];
      const results = await Promise.all([
        start('counter-deposit', cash(a, '3000', { depositSlip: slip })),
        start('counter-deposit', cash(b, '3000', { depositSlip: slip })),
      ]);
      expect(results.map(res => res.status).sort()).toEqual([202, 422]);
      expect(
        await q(
          'SELECT sum(balance)::text AS total FROM accounts WHERE account_number = ANY($1::text[])',
          [[a, b]],
        ),
      ).toEqual([{ total: '3000' }]);
    });

    it('TC-WF-423 a refused start leaves the file free for the corrected one', async () => {
      const slip = await fileId();
      const account = await number();
      await start('counter-deposit', big(account, { depositSlip: slip })).expect(422);
      await start('counter-deposit', cash(account, '1000', { depositSlip: slip })).expect(202);
    });

    it('TC-WF-424 a retry is the same run, also with the same file uploaded again; other bytes are not', async () => {
      const idem = randomUUID();
      const account = await number();
      const input = cash(account, '2000', { depositSlip: await fileId(pdf('một')) });
      const first = await start('counter-deposit', input, idem).expect(202);
      expect((await start('counter-deposit', input, idem).expect(202)).body.instanceId).toBe(
        first.body.instanceId,
      );
      const again = { ...input, depositSlip: await fileId(pdf('một')) };
      expect((await start('counter-deposit', again, idem).expect(202)).body.instanceId).toBe(
        first.body.instanceId,
      );
      const other = { ...input, depositSlip: await fileId(pdf('hai')) };
      expect((await start('counter-deposit', other, idem).expect(422)).body.errorCode).toBe(
        'IDEMPOTENCY_KEY_REUSED',
      );
    });

    it('TC-WF-425 after the start the record cannot be changed or removed', async () => {
      const slip = await fileId();
      await start('counter-deposit', cash(await number(), '1000', { depositSlip: slip })).expect(
        202,
      );
      for (const statement of [
        `UPDATE workflow_files SET name = 'khac.pdf' WHERE id = $1`,
        `UPDATE workflow_files SET instance_id = NULL, field_key = NULL WHERE id = $1`,
        `UPDATE workflow_files SET storage_key = 'x' WHERE id = $1`,
        `DELETE FROM workflow_files WHERE id = $1`,
      ]) {
        await expect(q(statement, [slip])).rejects.toThrow();
      }
    });
  });

  describe('downloading', () => {
    const bytes = pdf('chứng từ thật');
    let id: string;
    let instanceId: string;

    beforeAll(async () => {
      id = await fileId(bytes);
      const res = await start(
        'counter-deposit',
        big(await number(), { depositSlip: id, fundsDocument: await fileId() }),
      ).expect(202);
      instanceId = res.body.instanceId as string;
    });

    it('TC-WF-430 the starter and the checker of the run get the bytes, as an attachment', async () => {
      for (const who of [maker, checker]) {
        const res = await get(who, `/v1/workflow-files/${id}`)
          .buffer(true)
          .parse((stream, done) => {
            const chunks: Buffer[] = [];
            stream.on('data', (chunk: Buffer) => chunks.push(chunk));
            stream.on('end', () => done(null, Buffer.concat(chunks)));
          })
          .expect(200);
        expect(Buffer.compare(res.body as Buffer, bytes)).toBe(0);
        expect(res.headers['content-type']).toBe('application/pdf');
        expect(res.headers['content-disposition']).toBe("attachment; filename*=UTF-8''tep.pdf");
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['cache-control']).toBe('no-store');
      }
    });

    it('TC-WF-431 nobody else does: another maker, another checker, an admin, an auditor', async () => {
      for (const other of [await person('maker'), await person('checker')]) {
        expect((await get(other, `/v1/workflow-files/${id}`).expect(404)).body.errorCode).toBe(
          'WORKFLOW_NOT_FOUND',
        );
      }
      const admin = await app.issuer.token('admin', { sub: randomUUID() });
      await request(app.url)
        .get(`/v1/workflow-files/${id}`)
        .auth(admin, { type: 'bearer' })
        .expect(404);
      const auditor = await app.issuer.token('auditor', { sub: randomUUID() });
      await request(app.url)
        .get(`/v1/workflow-files/${id}`)
        .auth(auditor, { type: 'bearer' })
        .expect(403);
    });

    it('TC-WF-432 a file no run holds is nobody’s to download', async () => {
      await get(maker, `/v1/workflow-files/${await fileId()}`).expect(404);
      await get(maker, `/v1/workflow-files/${randomUUID()}`).expect(404);
    });

    it('TC-WF-433 each download is in the audit log, with the run and without the file name', async () => {
      const before = (await q(
        `SELECT count(*)::int AS n FROM audit_log WHERE action = 'workflow.file.download'`,
      )) as { n: number }[];
      await get(checker, `/v1/workflow-files/${id}`).expect(200);
      const rows = (await q(
        `SELECT * FROM audit_log WHERE action = 'workflow.file.download'`,
      )) as unknown[];
      expect(rows).toHaveLength(before[0].n + 1);
      expect(JSON.stringify(rows)).not.toContain('tep.pdf');
    });

    it('TC-WF-434 the run and the task show the file by name, with the id to fetch it', async () => {
      const slip = { type: 'file', value: 'tep.pdf', fileId: id };
      const task = await get(checker, `/v1/workflow-tasks/${await taskOf(instanceId)}`).expect(200);
      expect(task.body.fields).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'depositSlip', ...slip })]),
      );
      const run = await get(maker, `/v1/workflow-instances/${instanceId}`).expect(200);
      expect(run.body.fields).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'depositSlip', ...slip })]),
      );
    });
  });
});
