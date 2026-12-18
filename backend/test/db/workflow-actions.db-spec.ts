import { randomUUID } from 'node:crypto';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { checkLedgerInvariants } from '../support/invariants';
import { AuditService } from '@modules/audit';
import { DepositService } from '@modules/ledger';
import {
  IdentityService,
  UserDirectory,
  UserDirectoryError,
  type StaffRole,
} from '@modules/identity';
import { LocalUserDirectory } from '../../src/modules/identity/user-directory';
import { StaffDirectoryService } from '../../src/modules/workflow/staff/staff-directory.service';
import { CreateStaffAction } from '../../src/modules/workflow/actions/create-staff.action';
import { DepositAction } from '../../src/modules/workflow/actions/deposit.action';
import { DepositAllowance } from '../../src/modules/workflow/deposit-allowance';
import type { AccountReviewLockService } from '@modules/accounts';
import { ConfirmLockAction } from '@modules/workflow/actions/confirm-lock.action';
import { ReleaseLockAction } from '@modules/workflow/actions/release-lock.action';
import { ReviewLockAction } from '@modules/workflow/actions/review-lock.action';
import { ActionCatalogService } from '../../src/modules/workflow/actions/catalog';
import type { ActionContext } from '../../src/modules/workflow/actions/action';

const FUNDING = '00000000-0000-4000-8000-000000000001';

class FailingDirectory extends UserDirectory {
  emailOf(): Promise<string> {
    return Promise.reject(new Error('not used'));
  }
  createUser(_input: { email: string; role: StaffRole }): Promise<{ sub: string }> {
    return Promise.reject(new UserDirectoryError('PROVIDER_FAILED', 'down'));
  }
  removeUser(): Promise<void> {
    return Promise.resolve();
  }
}

/** Makes the account, then loses a race: someone else writes the same email before our insert. */
class RacingDirectory extends UserDirectory {
  emailOf(): Promise<string> {
    return Promise.reject(new Error('not used'));
  }
  readonly removed: string[] = [];
  constructor(private readonly beforeReturn: (email: string) => Promise<void>) {
    super();
  }
  async createUser(input: { email: string; role: StaffRole }): Promise<{ sub: string }> {
    await this.beforeReturn(input.email);
    return { sub: randomUUID() };
  }
  removeUser(email: string): Promise<void> {
    this.removed.push(email);
    return Promise.resolve();
  }
}

/** The two actions a workflow can call (ADR-25), against the real ledger and the real migrations. */
describe('Workflow actions', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let deposit: DepositAction;
  let createStaff: CreateStaffAction;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const get = <T>(type: new (...args: never[]) => T): T => app.app.get(type, { strict: false });

  const user = async (): Promise<string> =>
    (
      (await q('INSERT INTO users (cognito_sub) VALUES ($1) RETURNING id', [randomUUID()])) as {
        id: string;
      }[]
    )[0].id;
  /** A real instance row: `staff_directory.created_via_instance` points at one. */
  const instance = async (starterId: string): Promise<string> =>
    (
      (await q(
        `INSERT INTO workflow_instances (version_id, started_by, status, idempotency_key)
         SELECT v.id, $1, 'RUNNING', $2 FROM workflow_versions v
           JOIN workflow_definitions d ON d.id = v.definition_id WHERE d.key = 'create-staff' AND v.status = 'published'
         RETURNING id`,
        [starterId, randomUUID()],
      )) as { id: string }[]
    )[0].id;
  const ctx = (manager: ActionContext['manager'], over: Partial<ActionContext>): ActionContext => ({
    manager,
    instanceId: randomUUID(),
    nodeId: 'pay',
    starterId: randomUUID(),
    starterRoles: ['operator'],
    approverId: null,
    deciderId: null,
    decision: null,
    afterCommit: () => undefined,
    correlationId: randomUUID(),
    ...over,
  });
  const run = <T>(fn: (manager: ActionContext['manager']) => Promise<T>) =>
    app.source.transaction(fn);
  const accountNumber = async (id: string) =>
    (
      (await q('SELECT account_number FROM accounts WHERE id=$1', [id])) as {
        account_number: string;
      }[]
    )[0].account_number;
  const balance = async (id: string) =>
    ((await q('SELECT balance::text AS b FROM accounts WHERE id=$1', [id])) as { b: string }[])[0]
      .b;
  const actorOf = async (instanceId: string) =>
    (
      (await q(
        `SELECT initiated_by AS actor FROM transfers WHERE id = (SELECT transfer_id FROM idempotency_keys WHERE idem_key = $1)`,
        [`wf:${instanceId}:pay`],
      )) as { actor: string }[]
    )[0]?.actor;

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url);
    const staff = new StaffDirectoryService();
    deposit = new DepositAction(
      get(DepositService),
      new DepositAllowance(get(DepositService), app.limits as never),
    );
    createStaff = new CreateStaffAction(
      new LocalUserDirectory(),
      get(IdentityService),
      staff,
      get(AuditService),
    );
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });
  afterEach(async () => {
    expect((await checkLedgerInvariants(db.runner)).status).toBe('PASS');
  });

  it('TC-WF-80 registers exactly the five actions with their required parameters', () => {
    const locks = {} as AccountReviewLockService;
    const catalog = new ActionCatalogService(
      createStaff,
      deposit,
      new ReviewLockAction(locks),
      new ConfirmLockAction(locks),
      new ReleaseLockAction(locks),
    );
    expect(catalog.list().map(action => action.name)).toEqual([
      'confirm_lock',
      'create_staff_account',
      'deposit',
      'release_lock',
      'review_lock',
    ]);
    expect(catalog.has('deposit')).toBe(true);
    expect(catalog.has('create_staff_account')).toBe(true);
    expect(catalog.has('drop_database')).toBe(false);
    expect(catalog.requiredParams('deposit')).toEqual(['accountNumber', 'amount']);
    expect(catalog.requiredParams('create_staff_account')).toEqual(['email', 'role']);
  });

  it('TC-WF-81 deposits as the starter when nobody approved, and as the approver when someone did', async () => {
    const target = await seedDepositTarget(db.runner);
    const number = await accountNumber(target.accountId);
    const starter = await user();
    const approver = await user();
    const direct = randomUUID();
    const first = await run(m =>
      deposit.run(ctx(m, { instanceId: direct, starterId: starter }), {
        accountNumber: number,
        amount: '250000',
      }),
    );
    expect(first).toEqual({ ok: true });
    expect(await balance(target.accountId)).toBe('250000');
    expect(await balance(FUNDING)).toBe('-250000');
    expect(await actorOf(direct)).toBe(starter);

    const approved = randomUUID();
    await run(m =>
      deposit.run(ctx(m, { instanceId: approved, starterId: starter, approverId: approver }), {
        accountNumber: number,
        amount: '150000',
      }),
    );
    expect(await balance(target.accountId)).toBe('400000');
    expect(await actorOf(approved)).toBe(approver);
  });

  it('TC-WF-82 never posts the same step twice', async () => {
    const target = await seedDepositTarget(db.runner);
    const number = await accountNumber(target.accountId);
    const context = { instanceId: randomUUID(), starterId: await user() };
    const params = { accountNumber: number, amount: '100000' };
    await run(m => deposit.run(ctx(m, context), params));
    await expect(run(m => deposit.run(ctx(m, context), params))).rejects.toThrow(/already posted/i);
    expect(await balance(target.accountId)).toBe('100000');
  });

  it('TC-WF-83 refuses an unknown account, a locked account and an amount over the counter limit', async () => {
    const starterId = await user();
    const unknown = await run(m =>
      deposit.run(ctx(m, { starterId }), { accountNumber: '999999999999', amount: '1000' }),
    );
    expect(unknown).toEqual({ ok: false, errorCode: 'ACCOUNT_NOT_FOUND' });

    const locked = await seedDepositTarget(db.runner, 'LOCKED');
    const lockedResult = await run(async m =>
      deposit.run(ctx(m, { starterId }), {
        accountNumber: await accountNumber(locked.accountId),
        amount: '1000',
      }),
    );
    expect(lockedResult).toEqual({ ok: false, errorCode: 'ACCOUNT_NOT_ACTIVE' });
    expect(await balance(locked.accountId)).toBe('0');

    const active = await seedDepositTarget(db.runner);
    const cap = app.limits.deposit.perTx;
    app.limits.deposit.perTx = 2_000_000_000n;
    let tooBig;
    try {
      tooBig = await run(async m =>
        deposit.run(ctx(m, { starterId }), {
          accountNumber: await accountNumber(active.accountId),
          amount: '2000000001',
        }),
      );
    } finally {
      app.limits.deposit.perTx = cap;
    }
    expect(tooBig).toEqual({ ok: false, errorCode: 'DEPOSIT_LIMIT_EXCEEDED' });
    expect(await balance(active.accountId)).toBe('0');
  });

  it('TC-WF-84 refuses an amount that is not a positive whole number', async () => {
    const target = await seedDepositTarget(db.runner);
    const result = await run(async m =>
      deposit.run(ctx(m, { starterId: await user() }), {
        accountNumber: await accountNumber(target.accountId),
        amount: '12.5',
      }),
    );
    expect(result).toEqual({ ok: false, errorCode: 'INVALID_PARAMS' });
  });

  it('TC-WF-85 creates a staff account: user row, directory row, lowercase email, no email in the audit', async () => {
    const starterId = await user();
    const instanceId = await instance(starterId);
    const result = await run(m =>
      createStaff.run(ctx(m, { starterId, instanceId }), {
        email: 'Quang.Le@DBS.local',
        role: 'operator',
        kind: 'checker',
      }),
    );
    expect(result).toEqual({ ok: true });
    const rows = (await q(
      `SELECT s.email, s.role, s.kind, s.user_id AS "userId" FROM staff_directory s WHERE lower(s.email) = 'quang.le@dbs.local'`,
    )) as { email: string; role: string; kind: string; userId: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      email: 'quang.le@dbs.local',
      role: 'operator',
      kind: 'checker',
    });
    const audit = (await q(
      `SELECT action, target_type AS "targetType", target_id AS "targetId", metadata::text AS metadata
         FROM audit_log WHERE action = 'staff.create'`,
    )) as { action: string; targetType: string; targetId: string; metadata: string }[];
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ targetType: 'user', targetId: rows[0].userId });
    expect(audit[0].metadata).not.toMatch(/quang|@/i);
  });

  it('TC-WF-86 refuses the same email in another case, and a kind that does not fit the role', async () => {
    const starterId = await user();
    const instanceId = await instance(starterId);
    const create = (params: Record<string, string>) =>
      run(m => createStaff.run(ctx(m, { starterId, instanceId }), params));
    expect(await create({ email: 'dup.staff@dbs.local', role: 'admin' })).toEqual({ ok: true });
    expect(await create({ email: 'DUP.Staff@dbs.local', role: 'auditor' })).toEqual({
      ok: false,
      errorCode: 'STAFF_ALREADY_EXISTS',
    });
    expect(await create({ email: 'a1@dbs.local', role: 'admin', kind: 'maker' })).toEqual({
      ok: false,
      errorCode: 'INVALID_PARAMS',
    });
    expect(await create({ email: 'a2@dbs.local', role: 'operator' })).toEqual({
      ok: false,
      errorCode: 'INVALID_PARAMS',
    });
    expect(await create({ email: 'a3@dbs.local', role: 'customer' })).toEqual({
      ok: false,
      errorCode: 'INVALID_PARAMS',
    });
    expect(await create({ email: 'not-an-email', role: 'admin' })).toEqual({
      ok: false,
      errorCode: 'INVALID_PARAMS',
    });
  });

  it('TC-WF-87 writes nothing when the identity provider fails', async () => {
    const failing = new CreateStaffAction(
      new FailingDirectory(),
      get(IdentityService),
      new StaffDirectoryService(),
      get(AuditService),
    );
    const before = (await q('SELECT count(*)::int AS n FROM users')) as { n: number }[];
    const result = await run(async m =>
      failing.run(ctx(m, { starterId: await user() }), {
        email: 'down@dbs.local',
        role: 'admin',
      }),
    );
    expect(result).toEqual({ ok: false, errorCode: 'STAFF_PROVIDER_FAILED' });
    const after = (await q('SELECT count(*)::int AS n FROM users')) as { n: number }[];
    expect(after[0].n).toBe(before[0].n + 1); // only the starter made by this test
    expect(await q(`SELECT 1 FROM staff_directory WHERE email = 'down@dbs.local'`)).toEqual([]);
  });

  it('TC-WF-88 takes the identity-provider account back when the database write fails', async () => {
    const racing = new RacingDirectory(async email => {
      const other = await user();
      await q(`INSERT INTO staff_directory (user_id,email,role) VALUES ($1,$2,'auditor')`, [
        other,
        email,
      ]);
    });
    const action = new CreateStaffAction(
      racing,
      get(IdentityService),
      new StaffDirectoryService(),
      get(AuditService),
    );
    const starterId = await user();
    const instanceId = await instance(starterId);
    await expect(
      run(m =>
        action.run(ctx(m, { starterId, instanceId }), { email: 'race@dbs.local', role: 'admin' }),
      ),
    ).rejects.toThrow();
    expect(racing.removed).toEqual(['race@dbs.local']);
  });
});
