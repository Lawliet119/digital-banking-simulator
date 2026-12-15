import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { generateDevKeys, runTokenCli } from '../../src/scripts/dev-auth';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { IdentityService } from '@modules/identity';
import { StaffDirectoryService } from '../../src/modules/workflow/staff/staff-directory.service';
import { TransactionService } from '@database/transaction.service';

/** The staff directory (ADR-25) and the user row it hangs on, against the real migrations. */
describe('Staff directory', () => {
  let db: TempDatabase;
  let dataSource: DataSource;
  let identity: IdentityService;
  let staff: StaffDirectoryService;
  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    dataSource = await new DataSource({ type: 'postgres', url: db.url }).initialize();
    const transactions = new TransactionService(dataSource, {
      url: db.url,
      poolMax: 5,
      ssl: false,
      sslCaPath: undefined,
      lockTimeoutMs: 2000,
      statementTimeoutMs: 5000,
      idleInTransactionTimeoutMs: 10000,
    });
    identity = new IdentityService(transactions, dataSource);
    staff = new StaffDirectoryService();
  });
  afterAll(async () => {
    await dataSource?.destroy();
    await db?.drop();
  });

  const makeUser = (): Promise<string> =>
    dataSource.transaction(manager => identity.ensureUser(manager, randomUUID()));

  it('TC-WF-60 ensureUser returns the same users.id however often it is called', async () => {
    const sub = randomUUID();
    const first = await dataSource.transaction(manager => identity.ensureUser(manager, sub));
    const second = await dataSource.transaction(manager => identity.ensureUser(manager, sub));
    expect(second).toBe(first);
  });

  it('TC-WF-61 inserts a member and finds them by id and by email, whatever the case', async () => {
    const userId = await makeUser();
    await dataSource.transaction(manager =>
      staff.insert(manager, {
        userId,
        email: 'Quang.Le@dbs.local',
        role: 'operator',
        kind: 'checker',
        viaInstance: null,
      }),
    );
    await dataSource.transaction(async manager => {
      expect(await staff.find(manager, userId)).toEqual({
        email: 'Quang.Le@dbs.local',
        role: 'operator',
        kind: 'checker',
      });
      expect(await staff.findByEmail(manager, 'quang.le@DBS.local')).toEqual({ userId });
      expect(await staff.find(manager, randomUUID())).toBeUndefined();
    });
  });

  it('TC-WF-62 refuses a second account for the same email in another case', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const row = { role: 'admin' as const, kind: null, viaInstance: null };
    await dataSource.transaction(manager =>
      staff.insert(manager, { userId: a, email: 'dup@dbs.local', ...row }),
    );
    await expect(
      dataSource.transaction(manager =>
        staff.insert(manager, { userId: b, email: 'DUP@dbs.local', ...row }),
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('TC-WF-63 lists only operators of the asked kind, never the person excluded', async () => {
    const maker = await makeUser();
    const checkerA = await makeUser();
    const checkerB = await makeUser();
    const insert = (userId: string, email: string, kind: 'maker' | 'checker') =>
      dataSource.transaction(manager =>
        staff.insert(manager, { userId, email, role: 'operator', kind, viaInstance: null }),
      );
    await insert(maker, 'list-maker@dbs.local', 'maker');
    await insert(checkerA, 'list-a@dbs.local', 'checker');
    await insert(checkerB, 'list-b@dbs.local', 'checker');
    const listed = await dataSource.transaction(manager =>
      staff.list(manager, { role: 'operator', kind: 'checker' }, checkerA),
    );
    const ids = listed.map(row => row.userId);
    expect(ids).toContain(checkerB);
    expect(ids).not.toContain(checkerA);
    expect(ids).not.toContain(maker);
    expect(listed.find(row => row.userId === checkerB)?.email).toBe('list-b@dbs.local');
  });
  it('TC-WF-64 auth:dev-token --kind registers the account in the database, once, and prints only the token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbs-dev-auth-'));
    try {
      await generateDevKeys({ dir: join(dir, '.auth-local') });
      const run = async () => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await runTokenCli(
          ['--role', 'operator', '--kind', 'checker', '--sub', 'dev-wf-checker'],
          {
            nodeEnv: 'test',
            cwd: dir,
            databaseUrl: db.url,
            stdout: text => out.push(text),
            stderr: text => err.push(text),
          },
        );
        return { code, out, err };
      };
      const first = await run();
      const second = await run();
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      expect(first.out).toHaveLength(1);
      expect(first.err).toEqual([]);
      const rows = (await db.runner.query(
        `SELECT s.email, s.role, s.kind FROM staff_directory s JOIN users u ON u.id = s.user_id WHERE u.cognito_sub = 'dev-wf-checker'`,
      )) as { email: string; role: string; kind: string }[];
      expect(rows).toEqual([
        { email: 'dev-wf-checker@dbs.local', role: 'operator', kind: 'checker' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
