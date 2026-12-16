import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { lockForever, lockLegacy } from '../support/account-lock';
import { IdentityService } from '@modules/identity';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { seedDepositTarget, startDepositApp } from '../support/deposit-app';
import { TransferFixture } from '../support/transfer-facts-fixture';

type Kind = 'maker' | 'checker';
interface Person {
  token: string;
  id: string;
}
interface Target {
  accountId: string;
  userId: string;
  sub: string;
  number: string;
}

/**
 * Locking a customer account through the `fraud-review` workflow (ADR-26): a maker locks it for review, the
 * checker named at the start makes the lock permanent or lifts it, and nobody else and nothing else does.
 */
describe('fraud-review workflow', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let maker: Person;
  let checker: Person;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);

  const person = async (kind: Kind): Promise<Person> => {
    const sub = randomUUID();
    const token = await app.issuer.token('operator', { sub });
    await request(app.url).get('/v1/workflow-staff/me').auth(token, { type: 'bearer' });
    const id = (
      (await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[]
    )[0].id;
    await q(`INSERT INTO staff_directory (user_id,email,role,kind) VALUES ($1,$2,'operator',$3)`, [
      id,
      `${kind}-${sub.slice(0, 8)}@dbs.local`,
      kind,
    ]);
    return { token, id };
  };
  const target = async (): Promise<Target> => {
    const seeded = await seedDepositTarget(db.runner);
    const [row] = (await q('SELECT account_number AS n FROM accounts WHERE id=$1', [
      seeded.accountId,
    ])) as { n: string }[];
    return { ...seeded, number: row.n };
  };
  const start = (
    who: Person,
    account: Target,
    { key = 'fraud-review', idem = randomUUID(), checkerId = checker.id } = {},
  ) =>
    request(app.url)
      .post(`/v1/workflows/${key}/start`)
      .auth(who.token, { type: 'bearer' })
      .set('Idempotency-Key', idem)
      .send({
        input: {
          accountNumber: account.number,
          checker: checkerId,
          ...(key === 'fraud-review' && { reason: 'other' }),
        },
      });
  const decide = (who: Person, taskId: string, decision: 'approved' | 'rejected') =>
    request(app.url)
      .post(`/v1/workflow-tasks/${taskId}/decide`)
      .auth(who.token, { type: 'bearer' })
      .send({ decision, note: 'Đã kiểm tra' });
  const rowOf = async (accountId: string) =>
    (
      (await q(
        `SELECT status, lock_reason AS "lockReason", review_instance_id AS "reviewInstanceId"
           FROM accounts WHERE id=$1`,
        [accountId],
      )) as { status: string; lockReason: string | null; reviewInstanceId: string | null }[]
    )[0];
  const tasksOf = (instanceId: string) =>
    q('SELECT id, assignee_id AS "assigneeId", status FROM workflow_tasks WHERE instance_id=$1', [
      instanceId,
    ]) as Promise<{ id: string; assigneeId: string; status: string }[]>;
  const instanceOf = async (id: string) =>
    (
      (await q('SELECT status, error_code AS "errorCode" FROM workflow_instances WHERE id=$1', [
        id,
      ])) as { status: string; errorCode: string | null }[]
    )[0];
  const eventsOf = async (accountId: string): Promise<string[]> =>
    (
      (await q(
        `SELECT payload->>'newStatus' AS s FROM outbox_events
          WHERE aggregate_id=$1 AND event_type='AccountStatusChanged' ORDER BY id`,
        [accountId],
      )) as { s: string }[]
    ).map(row => row.s);
  const actorsOf = async (accountId: string, action: string): Promise<string[]> =>
    (
      (await q(
        `SELECT actor_user_id AS a FROM audit_log
          WHERE target_type='account' AND target_id=$1 AND action=$2`,
        [accountId, action],
      )) as { a: string }[]
    ).map(row => row.a);
  const flagBetween = async (fromId: string, toId: string): Promise<string> => {
    const t = await new TransferFixture(db.runner).transfer({
      from: fromId,
      to: toId,
      at: new Date().toISOString(),
    });
    await q('BEGIN');
    await q(
      `INSERT INTO risk_decisions(transfer_id,event_id,rule_set_version,rule_score,feature_snapshot)
       VALUES($1,$2,1,55,'{}'::jsonb)`,
      [t.id, randomUUID()],
    );
    await q(
      `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version) VALUES($1,55,'MEDIUM',1)`,
      [t.id],
    );
    await q(
      `INSERT INTO fraud_rule_hits(transfer_id,rule_id,weight,explanation) VALUES($1,'R1',30,'x'),($1,'R2',25,'y')`,
      [t.id],
    );
    await q('COMMIT');
    return t.id;
  };
  const flagsOf = (transferIds: string[]) =>
    q(
      `SELECT review_status AS status, reviewed_by AS "reviewedBy" FROM fraud_flags WHERE transfer_id = ANY($1::uuid[])`,
      [transferIds],
    ) as Promise<{ status: string; reviewedBy: string | null }[]>;
  const oldToken = (account: Target) =>
    app.issuer.token('customer', { sub: account.sub, iat: Math.floor(Date.now() / 1000) - 60 });
  const readAccounts = (token: string) =>
    request(app.url).get('/v1/accounts').auth(token, { type: 'bearer' });
  const underReview = async (): Promise<{
    account: Target;
    instanceId: string;
    taskId: string;
  }> => {
    const account = await target();
    const res = await start(maker, account).expect(202);
    const [task] = await tasksOf(res.body.instanceId);
    return { account, instanceId: res.body.instanceId as string, taskId: task.id };
  };

  /** A published workflow of its own with the given steps after the Start, as an admin could publish it. */
  const plant = async (
    key: string,
    steps: 'no-human' | 'no-resolution' | 'both-confirm' | 'both-release' | 'release-relock',
  ): Promise<void> => {
    const node = (id: string, type: string, config: unknown) => ({
      id,
      type,
      label: id,
      position: { x: 0, y: 0 },
      config,
    });
    const edge = (from: string, label: string, to: string) => ({
      id: `${from}:${label}`,
      from,
      to,
      label,
    });
    const api = (id: string, action: string) =>
      node(id, 'api', { action, params: { accountNumber: '{{accountNumber}}' } });
    const human = node('decide', 'human', { title: 'x', assignee: 'checker', requireNote: false });
    // What an admin could publish after the Human step, whatever its two buttons say.
    const decided = {
      'no-resolution': {
        nodes: [],
        edges: [edge('decide', 'approved', 'ok'), edge('decide', 'rejected', 'ok')],
      },
      'both-confirm': {
        nodes: [api('confirm', 'confirm_lock')],
        edges: [
          edge('decide', 'approved', 'confirm'),
          edge('decide', 'rejected', 'confirm'),
          edge('confirm', 'success', 'ok'),
          edge('confirm', 'failure', 'err'),
        ],
      },
      'both-release': {
        nodes: [api('release', 'release_lock')],
        edges: [
          edge('decide', 'approved', 'release'),
          edge('decide', 'rejected', 'release'),
          edge('release', 'success', 'ok'),
          edge('release', 'failure', 'err'),
        ],
      },
      'release-relock': {
        nodes: [
          api('release', 'release_lock'),
          api('relock', 'review_lock'),
          api('confirm', 'confirm_lock'),
        ],
        edges: [
          edge('decide', 'approved', 'confirm'),
          edge('decide', 'rejected', 'release'),
          edge('release', 'success', 'relock'),
          edge('release', 'failure', 'err'),
          edge('relock', 'success', 'confirm'),
          edge('relock', 'failure', 'err'),
          edge('confirm', 'success', 'ok'),
          edge('confirm', 'failure', 'err'),
        ],
      },
    };
    const nodes = [
      node('start', 'start', {
        fields: [
          { key: 'accountNumber', label: 'Số tài khoản', type: 'account_number', required: true },
          {
            key: 'checker',
            label: 'Checker',
            type: 'staff',
            required: true,
            staffFilter: { role: 'operator', kind: 'checker' },
          },
        ],
      }),
      api('lock', 'review_lock'),
      node('ok', 'end', { result: 'completed' }),
      node('err', 'end', { result: 'failed' }),
      ...(steps === 'no-human'
        ? [api('release', 'release_lock')]
        : [human, ...decided[steps].nodes]),
    ];
    const edges = [
      edge('start', 'next', 'lock'),
      edge('lock', 'failure', 'err'),
      ...(steps === 'no-human'
        ? [
            edge('lock', 'success', 'release'),
            edge('release', 'success', 'ok'),
            edge('release', 'failure', 'err'),
          ]
        : [edge('lock', 'success', 'decide'), ...decided[steps].edges]),
    ];
    await q(
      `WITH d AS (
         INSERT INTO workflow_definitions (key, name, start_roles, start_kind)
         VALUES ($1, $1, ARRAY['operator'], 'maker') RETURNING id)
       INSERT INTO workflow_versions (definition_id, version, status, graph, published_at)
       SELECT d.id, 1, 'published', $2::jsonb, now() FROM d`,
      [key, JSON.stringify({ nodes, edges })],
    );
  };

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    app = await startDepositApp(db.url, { workflow: true, fraud: true });
    maker = await person('maker');
    checker = await person('checker');
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('TC-FR-10 a start locks the account for review, revokes the owner and leaves the flags open', async () => {
    const account = await target();
    const other = await target();
    const flagged = await flagBetween(account.accountId, other.accountId);
    const token = await oldToken(account);
    await readAccounts(token).expect(200);
    const publish = jest.spyOn(IdentityService.prototype, 'publishRevocation');

    const res = await start(maker, account).expect(202);

    expect(res.body.status).toBe('WAITING');
    expect(await rowOf(account.accountId)).toEqual({
      status: 'LOCKED',
      lockReason: 'UNDER_REVIEW',
      reviewInstanceId: res.body.instanceId,
    });
    expect(await tasksOf(res.body.instanceId)).toEqual([
      { id: expect.any(String), assigneeId: checker.id, status: 'OPEN' },
    ]);
    const [user] = (await q('SELECT sessions_revoked_at AS at FROM users WHERE id=$1', [
      account.userId,
    ])) as { at: Date | null }[];
    expect(user.at).toBeInstanceOf(Date);
    expect(publish).toHaveBeenCalledWith(account.userId, user.at);
    const after = await readAccounts(token).expect(401);
    expect(after.body.errorCode).toBe('SESSION_REVOKED');
    expect(await eventsOf(account.accountId)).toEqual(['LOCKED']);
    expect(await actorsOf(account.accountId, 'account.lock')).toEqual([maker.id]);
    expect(await flagsOf([flagged])).toEqual([{ status: 'OPEN', reviewedBy: null }]);
  });

  it('TC-FR-11 approving makes the lock permanent and closes the flags of the account as the checker', async () => {
    const account = await target();
    const other = await target();
    const sent = await flagBetween(account.accountId, other.accountId);
    const received = await flagBetween(other.accountId, account.accountId);
    const res = await start(maker, account).expect(202);
    const [task] = await tasksOf(res.body.instanceId);

    const done = await decide(checker, task.id, 'approved').expect(200);

    expect(done.body).toEqual({ instanceStatus: 'COMPLETED' });
    expect(await rowOf(account.accountId)).toEqual({
      status: 'LOCKED',
      lockReason: 'CONFIRMED_FRAUD',
      reviewInstanceId: null,
    });
    expect(await flagsOf([sent, received])).toEqual([
      { status: 'CONFIRMED_FRAUD', reviewedBy: checker.id },
      { status: 'CONFIRMED_FRAUD', reviewedBy: checker.id },
    ]);
    expect((await actorsOf(account.accountId, 'account.lock')).sort()).toEqual(
      [maker.id, checker.id].sort(),
    );
    expect(await eventsOf(account.accountId)).toEqual(['LOCKED']);
  });

  it('TC-FR-12 rejecting lifts the lock as the checker and leaves the flags open', async () => {
    const account = await target();
    const other = await target();
    const flagged = await flagBetween(account.accountId, other.accountId);
    const res = await start(maker, account).expect(202);
    const [task] = await tasksOf(res.body.instanceId);

    const done = await decide(checker, task.id, 'rejected').expect(200);

    expect(done.body).toEqual({ instanceStatus: 'REJECTED' });
    expect(await rowOf(account.accountId)).toEqual({
      status: 'ACTIVE',
      lockReason: null,
      reviewInstanceId: null,
    });
    expect(await flagsOf([flagged])).toEqual([{ status: 'OPEN', reviewedBy: null }]);
    expect(await actorsOf(account.accountId, 'account.unlock')).toEqual([checker.id]);
    expect(await eventsOf(account.accountId)).toEqual(['LOCKED', 'ACTIVE']);
  });

  it.each(['CONFIRMED_FRAUD', 'OPERATOR_LOCK', null])(
    'TC-FR-13 a start on an account already locked for %s fails and touches nothing',
    async reason => {
      const account = await target();
      await lockLegacy(db.runner, account.accountId, reason);

      const res = await start(maker, account).expect(202);

      expect(res.body.status).toBe('FAILED');
      expect(await instanceOf(res.body.instanceId)).toEqual({
        status: 'FAILED',
        errorCode: 'ACCOUNT_ALREADY_LOCKED',
      });
      expect(await rowOf(account.accountId)).toEqual({
        status: 'LOCKED',
        lockReason: reason,
        reviewInstanceId: null,
      });
      expect(await eventsOf(account.accountId)).toEqual([]);
    },
  );

  it('TC-FR-13 a start on an account another run holds for review fails and leaves it with that run', async () => {
    const { account, instanceId } = await underReview();

    const res = await start(maker, account).expect(202);

    expect(await instanceOf(res.body.instanceId)).toEqual({
      status: 'FAILED',
      errorCode: 'ACCOUNT_ALREADY_LOCKED',
    });
    expect((await rowOf(account.accountId)).reviewInstanceId).toBe(instanceId);
  });

  it('TC-FR-14 a graph that would lift a review lock without a Human step locks nothing at all', async () => {
    await plant('review-no-human', 'no-human');
    const account = await target();

    const res = await start(maker, account, { key: 'review-no-human' }).expect(422);

    expect(res.body.errorCode).toBe('WORKFLOW_REVIEW_UNRESOLVED');
    expect(await rowOf(account.accountId)).toEqual({
      status: 'ACTIVE',
      lockReason: null,
      reviewInstanceId: null,
    });
    expect(
      await q(
        `SELECT 1 FROM workflow_instances i JOIN workflow_versions v ON v.id = i.version_id
           JOIN workflow_definitions d ON d.id = v.definition_id WHERE d.key = 'review-no-human'`,
      ),
    ).toEqual([]);
    expect(await eventsOf(account.accountId)).toEqual([]);
  });

  it('TC-FR-15 a graph that would end while still holding the review lock refuses the decision', async () => {
    await plant('review-no-resolution', 'no-resolution');
    const account = await target();
    const res = await start(maker, account, { key: 'review-no-resolution' }).expect(202);
    const [task] = await tasksOf(res.body.instanceId);

    for (const decision of ['approved', 'rejected'] as const) {
      const done = await decide(checker, task.id, decision).expect(422);
      expect(done.body.errorCode).toBe('WORKFLOW_REVIEW_UNRESOLVED');
    }

    expect(await tasksOf(res.body.instanceId)).toEqual([
      { id: task.id, assigneeId: checker.id, status: 'OPEN' },
    ]);
    expect((await rowOf(account.accountId)).lockReason).toBe('UNDER_REVIEW');
  });

  it.each([
    ['both-confirm', 'rejected'],
    ['both-release', 'approved'],
  ] as const)(
    'TC-FR-21 a graph that routes both decisions into one action (%s) does nothing on %s',
    async (steps, decision) => {
      await plant(`review-${steps}`, steps);
      const account = await target();
      const res = await start(maker, account, { key: `review-${steps}` }).expect(202);
      const [task] = await tasksOf(res.body.instanceId);

      const done = await decide(checker, task.id, decision).expect(422);
      expect(done.body.errorCode).toBe('WORKFLOW_REVIEW_UNRESOLVED');

      expect(await rowOf(account.accountId)).toEqual({
        status: 'LOCKED',
        lockReason: 'UNDER_REVIEW',
        reviewInstanceId: res.body.instanceId,
      });
    },
  );

  it('TC-FR-22 a graph cannot lock again after the checker lifted the lock, so it cannot confirm either', async () => {
    await plant('review-release-relock', 'release-relock');
    const account = await target();
    const res = await start(maker, account, { key: 'review-release-relock' }).expect(202);
    const [task] = await tasksOf(res.body.instanceId);

    const done = await decide(checker, task.id, 'rejected').expect(200);
    expect(done.body.instanceStatus).toBe('FAILED');

    expect(await rowOf(account.accountId)).toMatchObject({ status: 'ACTIVE', lockReason: null });
    expect(await actorsOf(account.accountId, 'account.lock')).toEqual([maker.id]);
  });

  it('TC-FR-16 only the named checker decides, and a maker cannot name themself', async () => {
    const { account, taskId } = await underReview();
    const stranger = await person('checker');
    for (const who of [maker, stranger]) {
      const res = await decide(who, taskId, 'rejected').expect(403);
      expect(res.body.errorCode).toBe('TASK_NOT_ASSIGNEE');
    }
    expect((await rowOf(account.accountId)).lockReason).toBe('UNDER_REVIEW');

    const free = await target();
    const self = await start(maker, free, { checkerId: maker.id }).expect(422);
    expect(self.body.errorCode).toBe('WORKFLOW_INPUT_INVALID');
    expect((await rowOf(free.accountId)).status).toBe('ACTIVE');
  });

  it('TC-FR-17 two makers starting on one account at once: one holds it, the other fails', async () => {
    const account = await target();
    const second = await person('maker');

    const both = await Promise.all([start(maker, account), start(second, account)]);

    expect(both.map(res => res.status)).toEqual([202, 202]);
    expect(both.map(res => res.body.status as string).sort()).toEqual(['FAILED', 'WAITING']);
    const failed = both.find(res => res.body.status === 'FAILED');
    expect((await instanceOf(failed?.body.instanceId as string)).errorCode).toBe(
      'ACCOUNT_ALREADY_LOCKED',
    );
    expect(await eventsOf(account.accountId)).toEqual(['LOCKED']);
  });

  it('TC-FR-18 the two decisions at once: one wins and the account matches the winner', async () => {
    const { account, taskId } = await underReview();

    const both = await Promise.all([
      decide(checker, taskId, 'approved'),
      decide(checker, taskId, 'rejected'),
    ]);

    expect(both.map(res => res.status).sort()).toEqual([200, 409]);
    expect(both.find(res => res.status === 409)?.body.errorCode).toBe('TASK_ALREADY_DECIDED');
    const won = both.find(res => res.status === 200)?.body.instanceStatus as string;
    expect(await rowOf(account.accountId)).toEqual(
      won === 'COMPLETED'
        ? { status: 'LOCKED', lockReason: 'CONFIRMED_FRAUD', reviewInstanceId: null }
        : { status: 'ACTIVE', lockReason: null, reviewInstanceId: null },
    );
  });

  it('TC-FR-19 a retry with the same Idempotency-Key is the same run, with one lock', async () => {
    const account = await target();
    const idem = randomUUID();

    const first = await start(maker, account, { idem }).expect(202);
    const again = await start(maker, account, { idem }).expect(202);

    expect(again.body).toEqual(first.body);
    expect(await eventsOf(account.accountId)).toEqual(['LOCKED']);
    expect(await actorsOf(account.accountId, 'account.lock')).toEqual([maker.id]);
  });

  it('TC-FR-20 the lock and the revocation stand when the publish after the commit fails', async () => {
    const account = await target();
    const token = await oldToken(account);
    const publish = jest
      .spyOn(IdentityService.prototype, 'publishRevocation')
      .mockRejectedValue(new Error('redis down'));

    const res = await start(maker, account).expect(202);
    expect(publish).toHaveBeenCalled();
    jest.restoreAllMocks();

    expect(res.body.status).toBe('WAITING');
    expect((await rowOf(account.accountId)).lockReason).toBe('UNDER_REVIEW');
    const after = await readAccounts(token).expect(401);
    expect(after.body.errorCode).toBe('SESSION_REVOKED');
  });

  /** What `GET /v1/customers/me` answers the owner, with a token issued after the lock revoked their sessions. */
  const profileOf = async (account: Target) => {
    const [row] = (await q(
      'SELECT floor(extract(epoch FROM sessions_revoked_at))::int AS s FROM users WHERE id=$1',
      [account.userId],
    )) as { s: number | null }[];
    const iat = row.s === null ? Math.floor(Date.now() / 1000) : row.s + 1;
    const token = await app.issuer.token('customer', { sub: account.sub, iat });
    return request(app.url).get('/v1/customers/me').auth(token, { type: 'bearer' });
  };

  it('TC-FR-30 the owner of an account under review is told it is under review', async () => {
    const { account } = await underReview();

    const res = await profileOf(account);

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errorCode: 'ACCOUNT_SUSPENDED', suspension: 'UNDER_REVIEW' });
  });

  it('TC-FR-31 once the checker makes the lock permanent, the owner is told it is locked', async () => {
    const { account, taskId } = await underReview();
    await decide(checker, taskId, 'approved').expect(200);

    const res = await profileOf(account);

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ errorCode: 'ACCOUNT_SUSPENDED', suspension: 'LOCKED' });
  });

  it('TC-FR-32 a permanent lock outranks a review on another account, and lifting the review does not unblock', async () => {
    const { account, taskId } = await underReview();
    const second = randomUUID();
    await q(
      `INSERT INTO accounts(id,customer_id,type,status)
       SELECT $1, customer_id, 'CHECKING', 'ACTIVE' FROM accounts WHERE id=$2`,
      [second, account.accountId],
    );
    await lockForever(db.runner, second);
    expect((await profileOf(account)).body.suspension).toBe('LOCKED');

    await decide(checker, taskId, 'rejected').expect(200);

    const after = await profileOf(account);
    expect(after.status).toBe(403);
    expect(after.body.suspension).toBe('LOCKED');
  });

  it.each(['CONFIRMED_FRAUD', 'SUSPICIOUS_ACTIVITY', 'COMPLIANCE_HOLD', null])(
    'TC-FR-33 a lock for %s reads as locked and the answer never carries the reason',
    async reason => {
      const account = await target();
      await lockLegacy(db.runner, account.accountId, reason);

      const res = await profileOf(account);

      expect(res.status).toBe(403);
      expect(res.body.suspension).toBe('LOCKED');
      expect(JSON.stringify(res.body)).not.toMatch(
        /lock_reason|lockReason|FRAUD|SUSPICIOUS|COMPLIANCE/,
      );
    },
  );
});
