import { randomUUID } from 'node:crypto';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import request from 'supertest';
import { maskName } from '@common/pii';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';
import { startDepositApp, type DepositApp } from '../support/deposit-app';
import { TransferFixture } from '../support/transfer-facts-fixture';
import { modulesForRole } from '../../src/modules';
import { FraudHttpModule } from '../../src/modules/risk/fraud-http.module';
import { AppRole } from '../../src/common/app-role/app-role';
import {
  createRolePermissionsFixture,
  expectAclDenied,
  flagInsert,
  hitInsert,
} from '../support/db-role-permissions';

const ROOT = '/v1/operator/fraud-flags';

/** ML M5: a decision that carries what the shadow model said, under a rule set that names its threshold. */
interface SeededMl {
  version: number;
  probability: number;
  top: { feature: string; label: string; contribution: number }[];
}
const ML_MODEL = 'lgbm-v1-20261202';
describe('DBS-129/130 actual operator fraud HTTP and PostgreSQL', () => {
  let db: TempDatabase,
    app: DepositApp,
    operator: string,
    fixture: TransferFixture,
    from: string,
    to: string;
  const q = (sql: string, args: unknown[] = []) => db.runner.query(sql, args);
  const get = (suffix = '', token = operator) =>
    request(app.url)
      .get(ROOT + suffix)
      .auth(token, { type: 'bearer' });
  const review = (id: string, decision = 'CONFIRMED_FRAUD') =>
    request(app.url)
      .post(`${ROOT}/${id}/review`)
      .auth(operator, { type: 'bearer' })
      .send({ decision, note: 'operator private note' });
  /**
   * BL-223: decision, flag and hits must agree at COMMIT. `high` makes a rule-only HIGH flag
   * (80 >= the high threshold 70 of rule set 1); otherwise MEDIUM 55 (40 <= 55 < 70).
   */
  async function seed(at: string, high = false, ml?: SeededMl): Promise<string> {
    const score = high ? 80 : 55;
    const level = score >= 70 ? 'HIGH' : 'MEDIUM';
    const t = await fixture.transfer({ from, to, at });
    await q('BEGIN');
    try {
      await q(
        `INSERT INTO risk_decisions(transfer_id,event_id,rule_set_version,rule_score,feature_snapshot,
          ml_model_id,ml_probability,ml_top_features)
        VALUES($1,$2,$4,$3,'{}'::jsonb,$5,$6,$7::jsonb)`,
        [
          t.id,
          randomUUID(),
          score,
          ml?.version ?? 1,
          ml ? ML_MODEL : null,
          ml ? ml.probability : null,
          ml ? JSON.stringify(ml.top) : null,
        ],
      );
      await q(
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,created_at) VALUES($1,$4,$5,$3,$2)`,
        [t.id, at, ml?.version ?? 1, score, level],
      );
      await q(
        `INSERT INTO fraud_rule_hits(transfer_id,rule_id,weight,explanation) VALUES($1,'R1',30,'6 giao dịch trong 10 phút'),($1,'R2',25,'Số tiền vượt ngưỡng trung vị')`,
        [t.id],
      );
      if (high)
        await q(
          `INSERT INTO fraud_rule_hits(transfer_id,rule_id,weight,explanation) VALUES($1,'R3',25,'Tài khoản mới chuyển số tiền lớn')`,
          [t.id],
        );
      await q('COMMIT');
    } catch (e) {
      await q('ROLLBACK');
      throw e;
    }
    return t.id;
  }
  /** A flag (decision, flag and two hits, as BL-223 wants them together) on a transfer between two chosen accounts. */
  async function flagBetween(
    fromId: string,
    toId: string,
    at: string,
    type: 'TRANSFER' | 'DEPOSIT' = 'TRANSFER',
  ): Promise<string> {
    const t = await fixture.transfer({ from: fromId, to: toId, at, type });
    await q('BEGIN');
    try {
      await q(
        `INSERT INTO risk_decisions(transfer_id,event_id,rule_set_version,rule_score,feature_snapshot)
         VALUES($1,$2,1,55,'{}'::jsonb)`,
        [t.id, randomUUID()],
      );
      await q(
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,created_at)
         VALUES($1,55,'MEDIUM',1,$2)`,
        [t.id, at],
      );
      await q(
        `INSERT INTO fraud_rule_hits(transfer_id,rule_id,weight,explanation) VALUES($1,'R1',30,'x'),($1,'R2',25,'y')`,
        [t.id],
      );
      await q('COMMIT');
    } catch (e) {
      await q('ROLLBACK');
      throw e;
    }
    return t.id;
  }
  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    // A missing real risk_decisions migration must fail, never create a test substitute.
    await q('SELECT transfer_id FROM risk_decisions LIMIT 0');
    app = await startDepositApp(db.url, { fraud: true });
    operator = await app.issuer.token('operator', { sub: randomUUID() });
    fixture = new TransferFixture(db.runner);
    [from, to] = await fixture.accounts(2);
  });
  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await db?.drop();
    }
  });

  it('loads HTTP module only in API/both roles', () => {
    expect(modulesForRole(AppRole.Api)).toContain(FraudHttpModule);
    expect(modulesForRole(AppRole.Both)).toContain(FraudHttpModule);
    expect(modulesForRole(AppRole.Worker)).not.toContain(FraudHttpModule);
  });

  it('documents operator examples and problem response types in OpenAPI', () => {
    const doc = SwaggerModule.createDocument(
      app.app,
      new DocumentBuilder()
        .addBearerAuth({ type: 'http', scheme: 'bearer' }, 'access-token')
        .build(),
    );
    for (const [path, method] of [
      ['/v1/operator/fraud-flags', 'get'],
      ['/v1/operator/fraud-flags/{transferId}', 'get'],
      ['/v1/operator/fraud-flags/{transferId}/review', 'post'],
    ] as const) {
      const operation = doc.paths[path][method]!;
      expect(operation.security).toContainEqual({ 'access-token': [] });
      for (const status of ['400', '401', '403', '500', '503']) {
        const response = operation.responses[status];
        if (!response || '$ref' in response) throw new Error(`Missing ${status} response`);
        expect(response.content?.['application/problem+json']).toBeDefined();
      }
    }
    const review = doc.paths['/v1/operator/fraud-flags/{transferId}/review'].post!;
    const conflict = review.responses['409'];
    if (!conflict || '$ref' in conflict) throw new Error('Missing conflict response');
    expect(conflict.description).toContain('FLAG_ALREADY_REVIEWED');
    const schemas = doc.components!.schemas! as Record<
      string,
      { properties: Record<string, { example?: unknown }> }
    >;
    expect(schemas.ReviewFraudDto.properties.decision.example).toBe('FALSE_POSITIVE');
    expect(schemas.FraudFlagDto.properties.score.example).toBe(78);
    expect(schemas.FraudProblemDto.properties.status.example).toBeUndefined();
    expect(schemas.FraudProblemDto.properties.errorCode.example).toBeUndefined();
    expect(conflict.content?.['application/problem+json'].examples).toMatchObject({
      alreadyReviewed: { value: { status: 409, errorCode: 'FLAG_ALREADY_REVIEWED' } },
    });
  });
  it('enforces actual signed token roles and does not expose existence', async () => {
    const id = await seed('2026-10-19T03:15:42.000001Z');
    for (const role of ['customer', 'admin', 'auditor'] as const) {
      const token = await app.issuer.token(role, { sub: randomUUID() });
      for (const suffix of ['', `/${id}`, `/${randomUUID()}`]) {
        const res = await get(suffix, token).expect(403);
        expect(res.body.errorCode).toBe('FORBIDDEN');
        expect(JSON.stringify(res.body)).not.toContain(id);
      }
      await request(app.url)
        .post(`${ROOT}/${id}/review`)
        .auth(token, { type: 'bearer' })
        .send({ decision: 'FALSE_POSITIVE' })
        .expect(403);
    }
    expect((await request(app.url).get(ROOT).expect(401)).body.errorCode).toBe('UNAUTHENTICATED');
    const expired = await app.issuer.token('operator', {
      sub: randomUUID(),
      iat: Math.floor(Date.now() / 1000) - 1200,
      exp: Math.floor(Date.now() / 1000) - 300,
    });
    expect((await get('', expired).expect(401)).body.errorCode).toBe('TOKEN_EXPIRED');
  });
  it('validates query, cursor, UUID and review body', async () => {
    for (const suffix of [
      '?review_status=bad',
      '?level=LOW',
      '?limit=0',
      '?limit=101',
      '?cursor=bad',
      '?level=HIGH&level=MEDIUM',
      '/not-a-uuid',
    ])
      await get(suffix).expect(400);
    const zeroYear = Buffer.from(
      JSON.stringify(['OPEN', null, 0, '0000-01-01T00:00:00.000001Z', randomUUID()]),
    ).toString('base64url');
    await get(`?cursor=${zeroYear}`).expect(400);
    const id = randomUUID();
    await review(id, 'OPEN').expect(400);
    await review(id).expect(404);
    await get(`/${id}`).expect(404);
  });
  it('audits each list with the actual operator and only safe count metadata', async () => {
    const spoofedCorrelationId = randomUUID();
    const res = await get('?limit=1').set('X-Correlation-Id', spoofedCorrelationId).expect(200);
    const correlationId = res.headers['x-correlation-id'];
    expect(correlationId).not.toBe(spoofedCorrelationId);
    const rows = await q(
      `SELECT a.actor_role,a.actor_user_id,a.metadata,a.target_type,a.target_id,
      u.id AS user_id FROM audit_log a JOIN users u ON u.id=a.actor_user_id
      WHERE a.action='fraud_flag.search' AND a.correlation_id=$1`,
      [correlationId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      actor_role: 'operator',
      actor_user_id: rows[0].user_id,
      user_id: rows[0].user_id,
      metadata: { count: res.body.items.length },
      target_type: 'fraud_flag_search',
      target_id: correlationId,
    });
    expect(rows[0].actor_user_id).toBeTruthy();
  });
  it('preserves microseconds and UUID ties across every keyset page', async () => {
    const ids: string[] = [];
    for (const at of [
      '2026-10-20T00:00:00.123451Z',
      '2026-10-20T00:00:00.123452Z',
      '2026-10-20T00:00:00.123452Z',
    ])
      ids.push(await seed(at));
    const high = await seed('2026-10-19T00:00:00.000000Z', true);
    ids.push(high);
    const expected = await q(
      `SELECT transfer_id FROM fraud_flags WHERE review_status='OPEN' ORDER BY CASE risk_level WHEN 'HIGH' THEN 0 ELSE 1 END,created_at DESC,transfer_id DESC`,
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await get(`?limit=1${cursor ? `&cursor=${cursor}` : ''}`).expect(200);
      expect(res.headers['cache-control']).toBe('no-store');
      seen.push(...res.body.items.map((x: { transferId: string }) => x.transferId));
      cursor = res.body.nextCursor as string | null;
      if (cursor) await get(`?limit=1&level=HIGH&cursor=${cursor}`).expect(400);
    } while (cursor);
    expect(seen).toEqual(expected.map((x: { transfer_id: string }) => x.transfer_id));
    expect(new Set(seen).size).toBe(seen.length);
    expect(ids.every(id => seen.includes(id))).toBe(true);
  });
  it('returns only the ten most recent ledger movements of the flagged sender', async () => {
    const transfers: string[] = [];
    for (let i = 0; i < 12; i++) {
      const at = new Date(Date.parse('2026-09-01T00:00:00Z') + i * 1000).toISOString();
      const row = await fixture.transfer({ from, to, at });
      transfers.push(row.id);
      await q(
        `INSERT INTO ledger_entries(transfer_id,account_id,direction,amount,balance_after,created_at)
         VALUES($1,$2,'DEBIT',500000,1000000,$3::timestamptz)`,
        [row.id, from, at],
      );
    }
    const flag = await seed('2026-10-20T12:00:00.000000Z');
    const response = await get(`/${flag}`).expect(200);
    expect(
      response.body.recentTransactions.map((row: { transferId: string }) => row.transferId),
    ).toEqual(transfers.slice(2).reverse());
    expect(response.body.recentTransactions[0]).toMatchObject({
      type: 'TRANSFER',
      direction: 'DEBIT',
      amount: '500000',
      balanceAfter: '1000000',
      counterpartyAccountId: to,
    });
  });
  it('returns the detail of an old flag with its score, no marks and an access audit', async () => {
    {
      const id = await seed('2026-10-21T00:00:00.000001Z');
      const res = await get(`/${id}`).expect(200);
      expect(res.body.score).toBe(55);
      expect(res.body).not.toHaveProperty('hits');
      expect(res.body.marks).toEqual([]);
      // The t = 0 assessment's own time, so the detail can order it before a 24-hour one.
      const [decision] = await q(
        `SELECT to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
           FROM risk_decisions WHERE transfer_id=$1`,
        [id],
      );
      expect(res.body.decidedAt).toBe(decision.at);
      expect(res.body).not.toHaveProperty('aiAssessment');
      expect(JSON.stringify(res.body)).not.toMatch(
        /feature_snapshot|inputSha|requestId|provider|Authorization|private note/,
      );
      const audit = await q(
        `SELECT actor_role,actor_user_id FROM audit_log WHERE action='fraud_flag.view' AND target_id=$1`,
        [id],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0].actor_role).toBe('operator');
      expect(audit[0].actor_user_id).toBeTruthy();
    }
  });
  it('BL-226 files the view under the transfer code and keeps the request code in metadata.id', async () => {
    const id = await seed('2026-10-21T01:00:00.000001Z');
    const res = await get(`/${id}`).expect(200);
    const requestCode = res.headers['x-correlation-id'];
    const [transfer] = await q('SELECT correlation_id FROM transfers WHERE id=$1', [id]);
    expect(requestCode).toBeTruthy();
    expect(requestCode).not.toBe(transfer.correlation_id);
    const audit = await q(
      `SELECT metadata,correlation_id FROM audit_log WHERE action='fraud_flag.view' AND target_id=$1`,
      [id],
    );
    expect(audit).toEqual([
      { correlation_id: transfer.correlation_id, metadata: { id: requestCode } },
    ]);
    // Same as the review line: a lookup by the request's own code no longer finds it.
    expect(await q('SELECT 1 FROM audit_log WHERE correlation_id=$1', [requestCode])).toEqual([]);
  });
  it('BL-226 leaves the list audit under the request code: a list is not one transaction', async () => {
    const res = await get().expect(200);
    const requestCode = res.headers['x-correlation-id'];
    const audit = await q(
      `SELECT target_id,correlation_id,metadata FROM audit_log WHERE action='fraud_flag.search' AND correlation_id=$1`,
      [requestCode],
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].target_id).toBe(requestCode);
  });
  it('UI v2: list and detail carry the amount and name both accounts', async () => {
    const id = await seed('2026-10-23T00:00:00.000001Z');
    const [expected] = (await q(
      `SELECT t.amount::text AS amount,
        a.account_number AS "fromAccountNumber", ca.full_name AS "fromOwnerName",
        b.account_number AS "toAccountNumber", cb.full_name AS "toOwnerName"
       FROM transfers t
       JOIN accounts a ON a.id = t.from_account_id LEFT JOIN customers ca ON ca.id = a.customer_id
       JOIN accounts b ON b.id = t.to_account_id LEFT JOIN customers cb ON cb.id = b.customer_id
       WHERE t.id = $1`,
      [id],
    )) as Record<string, string>[];
    expect(expected.fromOwnerName).toEqual(expect.any(String));
    // Staff screens show the masked name (P3).
    expected.fromOwnerName = maskName(expected.fromOwnerName);
    expected.toOwnerName = maskName(expected.toOwnerName);
    const list = (await get('?limit=100').expect(200)).body as { items: { transferId: string }[] };
    expect(list.items.find(item => item.transferId === id)).toMatchObject(expected);
    expect((await get(`/${id}`).expect(200)).body).toMatchObject(expected);
  });
  it('TC-FLAG-LOCK-01: the detail carries the status of both accounts and says no owner is shared', async () => {
    const id = await seed('2026-10-23T00:00:00.000010Z');
    const body = (await get(`/${id}`).expect(200)).body as Record<string, unknown>;
    expect(body).toMatchObject({
      fromAccountStatus: 'ACTIVE',
      toAccountStatus: 'ACTIVE',
      sameOwner: false,
    });
    await q(`UPDATE accounts SET status='LOCKED' WHERE id=$1`, [to]);
    try {
      const locked = (await get(`/${id}`).expect(200)).body as Record<string, unknown>;
      expect(locked).toMatchObject({ fromAccountStatus: 'ACTIVE', toAccountStatus: 'LOCKED' });
    } finally {
      await q(`UPDATE accounts SET status='ACTIVE' WHERE id=$1`, [to]);
    }
  });
  it('TC-FLAG-LOCK-02: sameOwner is by customer, not by name; the SYSTEM account has no status', async () => {
    // `from` and `to` are two customers with the same name: not the same owner (TC-FLAG-LOCK-01).
    const [owner] = await q('SELECT customer_id AS "customerId" FROM accounts WHERE id=$1', [from]);
    const [sibling] = await fixture.accounts(1, { customerId: owner.customerId });
    const same = await flagBetween(from, sibling, '2026-10-23T00:00:00.000012Z');
    expect((await get(`/${same}`).expect(200)).body).toMatchObject({
      sameOwner: true,
      fromAccountStatus: 'ACTIVE',
      toAccountStatus: 'ACTIVE',
    });
    // The SYSTEM funding account has no customer: null, never "ACTIVE" (the lock endpoint answers 404 for it).
    const funding = '00000000-0000-4000-8000-000000000001';
    const deposit = await flagBetween(funding, to, '2026-10-23T00:00:00.000013Z');
    expect((await get(`/${deposit}`).expect(200)).body).toMatchObject({
      fromAccountStatus: null,
      toAccountStatus: 'ACTIVE',
      sameOwner: false,
    });
  });
  /** The review state of flags, keyed by transfer id. */
  const states = async (...ids: string[]): Promise<string[]> => {
    const rows = (await q(
      'SELECT transfer_id::text AS id, review_status AS s FROM fraud_flags WHERE transfer_id = ANY($1::uuid[])',
      [ids],
    )) as { id: string; s: string }[];
    const byId = new Map(rows.map(row => [row.id, row.s]));
    return ids.map(id => byId.get(id) ?? '?');
  };
  const closedBy = async (...ids: string[]): Promise<(string | null)[]> => {
    const rows = (await q(
      'SELECT transfer_id::text AS id, closed_by_action AS c FROM fraud_flags WHERE transfer_id = ANY($1::uuid[])',
      [ids],
    )) as { id: string; c: string | null }[];
    const byId = new Map(rows.map(row => [row.id, row.c]));
    return ids.map(id => (byId.has(id) ? byId.get(id)! : '?'));
  };
  const lock = (accountId: string, reason: string) =>
    request(app.url)
      .post(`/v1/operator/accounts/${accountId}/lock`)
      .auth(operator, { type: 'bearer' })
      .send({ reason });

  it('TC-M10-LOCK-01: a lock for CONFIRMED_FRAUD closes the open flags of the account as fraud, other reasons do not', async () => {
    const [a, b, c] = await fixture.accounts(3);
    const ab = await flagBetween(a, b, '2026-10-24T00:00:00.000001Z');
    const bc = await flagBetween(b, c, '2026-10-24T00:00:00.000002Z');
    const ca = await flagBetween(c, a, '2026-10-24T00:00:00.000003Z');
    const reviewedBefore = await flagBetween(a, b, '2026-10-24T00:00:00.000004Z');
    await review(reviewedBefore, 'FALSE_POSITIVE').expect(200);

    // Locked for another reason: the flags wait for a conclusion.
    await lock(b, 'OPERATOR_LOCK').expect(200);
    expect(await states(ab, bc, ca)).toEqual(['OPEN', 'OPEN', 'OPEN']);

    // Locked again for fraud (the account is already locked): the flags it sent or received close.
    const res = await lock(b, 'CONFIRMED_FRAUD').expect(200);
    expect(await states(ab, bc, ca, reviewedBefore)).toEqual([
      'CONFIRMED_FRAUD',
      'CONFIRMED_FRAUD',
      'OPEN',
      'FALSE_POSITIVE',
    ]);
    const rows = (await q(
      `SELECT f.reviewed_by::text AS by, a.correlation_id AS code, t.correlation_id AS chain, a.metadata
         FROM fraud_flags f
         JOIN transfers t ON t.id = f.transfer_id
         JOIN audit_log a ON a.target_id = f.transfer_id::text AND a.action = 'fraud_flag.review'
        WHERE f.transfer_id = ANY($1::uuid[])`,
      [[ab, bc]],
    )) as { by: string; code: string; chain: string; metadata: Record<string, unknown> }[];
    expect(rows).toHaveLength(2);
    const [locker] = (await q(
      `SELECT actor_user_id::text AS id FROM audit_log WHERE action = 'account.lock' AND correlation_id = $1`,
      [res.headers['x-correlation-id']],
    )) as { id: string }[];
    for (const row of rows) {
      expect(row.by).toBe(locker.id);
      expect(row.code).toBe(row.chain);
      expect(row.metadata).toEqual({
        reason: 'CONFIRMED_FRAUD',
        id: res.headers['x-correlation-id'],
        closedBy: 'ACCOUNT_LOCK',
      });
    }
    // TC-M10-P6-01 (BL-467): the flags closed by the lock say so; the one reviewed before says REVIEW.
    expect(await closedBy(ab, bc, ca, reviewedBefore)).toEqual([
      'ACCOUNT_LOCK',
      'ACCOUNT_LOCK',
      null,
      'REVIEW',
    ]);
    const detail = await get(`/${ab}`).expect(200);
    expect(detail.body.closedByAction).toBe('ACCOUNT_LOCK');

    // A first lock for fraud closes too.
    await lock(c, 'CONFIRMED_FRAUD').expect(200);
    expect(await states(ca)).toEqual(['CONFIRMED_FRAUD']);
  });

  it('TC-M10-LOCK-02: dismissing a graph alert closes its open flags as false positives, a concluded one stays', async () => {
    const [d, e] = await fixture.accounts(2);
    const de = await flagBetween(d, e, '2026-10-25T00:00:00.000001Z');
    const ed = await flagBetween(e, d, '2026-10-25T00:00:00.000002Z');
    const outside = await flagBetween(d, e, '2026-10-25T00:00:00.000003Z');
    await review(ed, 'CONFIRMED_FRAUD').expect(200);
    const [alert] = (await q(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score)
       VALUES('LAYERING_CYCLE', $1::uuid[], $2::uuid[], 80) RETURNING id::text AS id`,
      [
        [d, e],
        [de, ed],
      ],
    )) as { id: string }[];
    await request(app.url)
      .post(`/v1/operator/graph-alerts/${alert.id}/review`)
      .auth(operator, { type: 'bearer' })
      .send({ status: 'DISMISSED' })
      .expect(200);
    expect(await states(de, ed, outside)).toEqual(['FALSE_POSITIVE', 'CONFIRMED_FRAUD', 'OPEN']);
    // TC-M10-P6-02 (BL-467): the dismiss marks only the flag it closed.
    expect(await closedBy(de, ed, outside)).toEqual(['RING_DISMISS', 'REVIEW', null]);
    const [line] = (await q(
      `SELECT metadata FROM audit_log WHERE action = 'fraud_flag.review' AND target_id = $1`,
      [de],
    )) as { metadata: Record<string, unknown> }[];
    expect(line.metadata).toMatchObject({
      reason: 'FRAUD_FALSE_POSITIVE',
      closedBy: 'RING_DISMISS',
    });
  });

  it('TC-M10-P2-01 (BL-469): the lock preview lists each customer account with its fund flag and the open flags a lock closes, and a lock closes exactly those', async () => {
    const [d, e, f, g] = await fixture.accounts(4);
    const de = await flagBetween(d, e, '2026-10-26T00:00:00.000001Z');
    const ef = await flagBetween(e, f, '2026-10-26T00:00:00.000002Z');
    const fd = await flagBetween(f, d, '2026-10-26T00:00:00.000003Z');
    // Outside the ring, months earlier: a lock of d still closes it (receiver side, any time).
    const gd = await flagBetween(g, d, '2026-07-01T00:00:00.000001Z');
    await review(fd, 'FALSE_POSITIVE').expect(200);
    await q('UPDATE accounts SET deferred_credit = true WHERE id = $1', [e]);
    const [alert] = (await q(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score)
       VALUES('LAYERING_CYCLE', $1::uuid[], $2::uuid[], 80) RETURNING id::text AS id`,
      [
        [d, e, f, '00000000-0000-4000-8000-000000000001'],
        [de, ef, fd],
      ],
    )) as { id: string }[];
    const preview = await request(app.url)
      .get(`/v1/operator/graph-alerts/${alert.id}/lock-preview`)
      .auth(operator, { type: 'bearer' })
      .expect(200);
    expect(preview.body.alertId).toBe(alert.id);
    const byId = new Map(
      (preview.body.accounts as { accountId: string }[]).map(a => [a.accountId, a]),
    );
    // The SYSTEM account has no owner and cannot be locked: it is not listed.
    expect([...byId.keys()].sort()).toEqual([d, e, f].sort());
    expect(byId.get(d)).toMatchObject({
      status: 'ACTIVE',
      fund: false,
      sentOpenFlags: 1,
      receivedOpenFlags: 1,
      openFlagTransferIds: [de, gd].sort(),
    });
    expect(byId.get(e)).toMatchObject({
      fund: true,
      sentOpenFlags: 1,
      receivedOpenFlags: 1,
      openFlagTransferIds: [de, ef].sort(),
    });
    expect(byId.get(f)).toMatchObject({
      sentOpenFlags: 0,
      receivedOpenFlags: 1,
      openFlagTransferIds: [ef],
    });
    expect(byId.get(d)).toHaveProperty('ownerName');
    expect(byId.get(d)).toHaveProperty('accountNumber');

    // The preview and the lock share one predicate: locking d closes exactly the flags listed for d.
    await lock(d, 'CONFIRMED_FRAUD').expect(200);
    const closed = (await q(
      `SELECT transfer_id::text AS id FROM fraud_flags
        WHERE closed_by_action = 'ACCOUNT_LOCK' AND transfer_id = ANY($1::uuid[]) ORDER BY 1`,
      [[de, ef, fd, gd]],
    )) as { id: string }[];
    expect(closed.map(r => r.id)).toEqual([de, gd].sort());

    // Operators only; an unknown alert is 404; each preview is audited as a view of the alert.
    const customer = await app.issuer.token('customer', { sub: randomUUID() });
    await request(app.url)
      .get(`/v1/operator/graph-alerts/${alert.id}/lock-preview`)
      .auth(customer, { type: 'bearer' })
      .expect(403);
    await request(app.url)
      .get('/v1/operator/graph-alerts/999999999/lock-preview')
      .auth(operator, { type: 'bearer' })
      .expect(404);
    const views = (await q(
      `SELECT count(*)::int AS n FROM audit_log WHERE action = 'graph_alert.view' AND target_id = $1`,
      [alert.id],
    )) as { n: number }[];
    expect(views[0].n).toBe(1);
  });

  it('TC-M10-P3-01 (BL-474): reopening a REVIEWED ring reopens the flags its fraud locks closed, never a reviewed or dismissed one nor one still behind a fraud lock, and the alert can be concluded again', async () => {
    const [d, e, f, h, x] = await fixture.accounts(5);
    const de = await flagBetween(d, e, '2026-10-27T00:00:00.000001Z');
    const ef = await flagBetween(e, f, '2026-10-27T00:00:00.000002Z');
    const fd = await flagBetween(f, d, '2026-10-27T00:00:00.000003Z');
    // h, outside the ring, stays locked for fraud: the flag h -> d stays closed.
    const hd = await flagBetween(h, d, '2026-10-27T00:00:00.000004Z');
    // x -> e is closed by dismissing another ring: RING_DISMISS, never reopened here.
    const xe = await flagBetween(x, e, '2026-10-27T00:00:00.000005Z');
    await review(fd, 'CONFIRMED_FRAUD').expect(200);
    const alertOf = async (accounts: string[], transfers: string[]) =>
      (
        (await q(
          `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score)
           VALUES('LAYERING_CYCLE', $1::uuid[], $2::uuid[], 80) RETURNING id::text AS id`,
          [accounts, transfers],
        )) as { id: string }[]
      )[0].id;
    const conclude = (id: string, status: string) =>
      request(app.url)
        .post(`/v1/operator/graph-alerts/${id}/review`)
        .auth(operator, { type: 'bearer' })
        .send({ status });
    const reopen = (id: string, token = operator) =>
      request(app.url)
        .post(`/v1/operator/graph-alerts/${id}/reopen`)
        .auth(token, { type: 'bearer' });
    const unlock = (accountId: string) =>
      request(app.url)
        .post(`/v1/operator/accounts/${accountId}/unlock`)
        .auth(operator, { type: 'bearer' })
        .send({ reason: 'OPERATOR_UNLOCK' })
        .expect(200);
    const other = await alertOf([x, e], [xe]);
    await conclude(other, 'DISMISSED').expect(200);
    const ring = await alertOf([d, e, f], [de, ef, fd]);
    await lock(h, 'CONFIRMED_FRAUD').expect(200);
    for (const id of [d, e, f]) await lock(id, 'CONFIRMED_FRAUD').expect(200);
    await conclude(ring, 'REVIEWED').expect(200);
    const flags = async () =>
      (await q(
        `SELECT transfer_id::text AS id, review_status, closed_by_action, reviewed_by IS NULL AS no_reviewer,
                reviewed_at IS NULL AS no_time, review_note IS NULL AS no_note
           FROM fraud_flags WHERE transfer_id = ANY($1::uuid[])`,
        [[de, ef, fd, hd, xe]],
      )) as { id: string; review_status: string; closed_by_action: string | null }[];
    const byId = async () => new Map((await flags()).map(row => [row.id, row]));
    const before = await byId();
    expect([de, ef, fd, hd, xe].map(id => before.get(id)?.closed_by_action)).toEqual([
      'ACCOUNT_LOCK',
      'ACCOUNT_LOCK',
      'REVIEW',
      'ACCOUNT_LOCK',
      'RING_DISMISS',
    ]);

    for (const id of [d, e, f]) await unlock(id);
    const res = await reopen(ring).expect(200);
    expect(res.body).toMatchObject({ alertId: ring, status: 'OPEN' });
    expect(res.body.reopenedFlagTransferIds).toEqual([de, ef].sort());
    const after = await byId();
    for (const id of [de, ef]) {
      expect(after.get(id)).toEqual({
        id,
        review_status: 'OPEN',
        closed_by_action: null,
        no_reviewer: true,
        no_time: true,
        no_note: true,
      });
    }
    expect(after.get(fd)).toMatchObject({
      review_status: 'CONFIRMED_FRAUD',
      closed_by_action: 'REVIEW',
    });
    expect(after.get(hd)).toMatchObject({
      review_status: 'CONFIRMED_FRAUD',
      closed_by_action: 'ACCOUNT_LOCK',
    });
    expect(after.get(xe)).toMatchObject({
      review_status: 'FALSE_POSITIVE',
      closed_by_action: 'RING_DISMISS',
    });
    expect(
      await q(
        `SELECT action, target_id, metadata FROM audit_log
          WHERE action IN ('fraud_flag.reopen', 'graph_alert.reopen') ORDER BY action, target_id`,
      ),
    ).toEqual([
      ...[de, ef].sort().map(id => ({
        action: 'fraud_flag.reopen',
        target_id: id,
        metadata: { closedBy: 'ACCOUNT_LOCK' },
      })),
      { action: 'graph_alert.reopen', target_id: ring, metadata: { count: 2 } },
    ]);

    // The alert reads OPEN with no reviewer, in the detail and in the list.
    const detail = await request(app.url)
      .get(`/v1/operator/graph-alerts/${ring}`)
      .auth(operator, { type: 'bearer' })
      .expect(200);
    expect(detail.body.alert).toMatchObject({ status: 'OPEN', reviewedBy: null, reviewedAt: null });
    const open = await request(app.url)
      .get('/v1/operator/graph-alerts?status=OPEN&limit=100')
      .auth(operator, { type: 'bearer' })
      .expect(200);
    expect((open.body.items as { id: string }[]).filter(item => item.id === ring)).toHaveLength(1);

    // Only a REVIEWED alert reopens: twice is 409, a dismissed one is 409, an unknown one 404, staff only.
    await reopen(ring).expect(409);
    await reopen(other).expect(409);
    await reopen('999999999').expect(404);
    await reopen(ring, await app.issuer.token('customer', { sub: randomUUID() })).expect(403);

    // It can be concluded again (next generation), once; two concurrent reopens give one 200 and one 409.
    await conclude(ring, 'REVIEWED').expect(200);
    await conclude(ring, 'DISMISSED').expect(409);
    const both = await Promise.all([reopen(ring), reopen(ring)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(
      await q(
        'SELECT generation, status FROM graph_alert_reviews WHERE alert_id = $1::bigint ORDER BY generation',
        [ring],
      ),
    ).toEqual([
      { generation: 0, status: 'REVIEWED' },
      { generation: 1, status: 'REOPENED' },
      { generation: 2, status: 'REVIEWED' },
      { generation: 3, status: 'REOPENED' },
    ]);
  });

  it('UI v2: summary counts flags per review state, audits, and is for the operator only', async () => {
    const id = await seed('2026-10-23T00:00:00.000002Z');
    const before = (await get('/summary').expect(200)).body as {
      open: number;
      confirmedFraud: number;
      falsePositive: number;
    };
    await review(id, 'FALSE_POSITIVE').expect(200);
    const res = await get('/summary').expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      open: before.open - 1,
      confirmedFraud: before.confirmedFraud,
      falsePositive: before.falsePositive + 1,
    });
    expect(
      await q(
        "SELECT outcome FROM audit_log WHERE action='fraud_flag.search' AND correlation_id=$1",
        [res.headers['x-correlation-id']],
      ),
    ).toEqual([{ outcome: 'SUCCESS' }]);
    await request(app.url).get(`${ROOT}/summary`).expect(401);
    for (const role of ['customer', 'auditor', 'admin'] as const) {
      await get('/summary', await app.issuer.token(role, { sub: randomUUID() })).expect(403);
    }
  });
  it('fails closed for list/detail and rolls review back when real audit INSERT fails', async () => {
    const id = await seed('2026-10-22T00:00:00.000001Z');
    await q(
      `CREATE FUNCTION reject_fraud_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action IN ('fraud_flag.search','fraud_flag.view','fraud_flag.review') THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$`,
    );
    await q(
      'CREATE TRIGGER reject_fraud_audit BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION reject_fraud_audit()',
    );
    try {
      const list = await get().expect(500);
      expect(list.body).not.toHaveProperty('items');
      expect(JSON.stringify(list.body)).not.toContain(id);
      expect(JSON.stringify(list.body)).not.toMatch(/fromAccountId|toAccountId|audit unavailable/);
      const read = await get(`/${id}`).expect(500);
      expect(JSON.stringify(read.body)).not.toContain('6 giao');
      await review(id).expect(500);
      const [row] = await q(
        'SELECT review_status,reviewed_by,reviewed_at FROM fraud_flags WHERE transfer_id=$1',
        [id],
      );
      expect(row).toEqual({ review_status: 'OPEN', reviewed_by: null, reviewed_at: null });
    } finally {
      await q('DROP TRIGGER reject_fraud_audit ON audit_log');
      await q('DROP FUNCTION reject_fraud_audit()');
    }
  });
  it('allows exactly one simultaneous review with correct actor and exactly one audit, no outbox', async () => {
    const id = await seed('2026-10-23T00:00:00.000001Z');
    const [before] = await q('SELECT count(*)::int AS n FROM outbox_events');
    const results = await Promise.all([review(id), review(id, 'FALSE_POSITIVE')]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(results.find(r => r.status === 409)!.body.errorCode).toBe('FLAG_ALREADY_REVIEWED');
    const [row] = await q(
      'SELECT review_status,reviewed_by,reviewed_at,review_note,closed_by_action FROM fraud_flags WHERE transfer_id=$1',
      [id],
    );
    expect(row.review_status).toBe(results.find(r => r.status === 200)!.body.reviewStatus);
    expect(row.reviewed_at).toBeTruthy();
    expect(row.review_note).toBe('operator private note');
    expect(row.closed_by_action).toBe('REVIEW');
    const audit = await q(
      `SELECT actor_user_id,actor_role,metadata,correlation_id FROM audit_log WHERE action='fraud_flag.review' AND target_id=$1`,
      [id],
    );
    const winner = results.find(r => r.status === 200)!;
    const [transfer] = await q('SELECT correlation_id FROM transfers WHERE id=$1', [id]);
    // DBS-135: the line is under the transfer's code; the winning request's own code is in metadata.id.
    expect(audit).toEqual([
      {
        actor_user_id: row.reviewed_by,
        actor_role: 'operator',
        correlation_id: transfer.correlation_id,
        metadata: {
          reason:
            row.review_status === 'CONFIRMED_FRAUD' ? 'CONFIRMED_FRAUD' : 'FRAUD_FALSE_POSITIVE',
          id: winner.headers['x-correlation-id'],
          closedBy: 'REVIEW',
        },
      },
    ]);
    expect(winner.headers['x-correlation-id']).not.toBe(transfer.correlation_id);
    const [after] = await q('SELECT count(*)::int AS n FROM outbox_events');
    expect(after.n).toBe(before.n);
  });
  it('combines status and level filters and rejects a second sequential review', async () => {
    const id = await seed('2026-10-24T00:00:00.000001Z', true);
    await review(id, 'FALSE_POSITIVE').expect(200);
    await review(id).expect(409);
    const selected = await get('?review_status=FALSE_POSITIVE&level=HIGH').expect(200);
    expect(selected.body.items.map((row: { transferId: string }) => row.transferId)).toContain(id);
    const excluded = await get('?review_status=FALSE_POSITIVE&level=MEDIUM').expect(200);
    expect(excluded.body.items.map((row: { transferId: string }) => row.transferId)).not.toContain(
      id,
    );
  });
  it.each([
    ['CONFIRMED_FRAUD', 'CONFIRMED_FRAUD'],
    ['FALSE_POSITIVE', 'FRAUD_FALSE_POSITIVE'],
  ])(
    'audits actor and exact conclusion for %s without the private note',
    async (decision, reason) => {
      const id = await seed('2026-10-25T00:00:00.000001Z');
      const res = await review(id, decision).expect(200);
      const rows = await q(
        `SELECT a.actor_user_id,a.actor_role,a.metadata,a.correlation_id,f.reviewed_by
       FROM audit_log a JOIN fraud_flags f ON f.transfer_id=$1
       WHERE a.target_id=$1::text AND a.action='fraud_flag.review'`,
        [id],
      );
      expect(rows).toHaveLength(1);
      const [transfer] = await q('SELECT correlation_id FROM transfers WHERE id=$1', [id]);
      expect(rows[0]).toEqual({
        actor_user_id: rows[0].reviewed_by,
        reviewed_by: rows[0].reviewed_by,
        actor_role: 'operator',
        correlation_id: transfer.correlation_id,
        metadata: { reason, id: res.headers['x-correlation-id'], closedBy: 'REVIEW' },
      });
      expect(rows[0].actor_user_id).toBeTruthy();
    },
  );
  /** A flag of the one score (rule set 7): the decision at t = 0, a MODEL flag with three reasons, and optional later marks. */
  async function seedModel(
    at: string,
    score: number,
    marks: { hours: 24 | 168; score: number }[] = [],
  ): Promise<{ id: string; top: { label: string; contribution: number }[] }> {
    const top = [
      {
        feature: 'in_out_ratio',
        label: 'Tỉ lệ tiền vào so với tiền ra của người gửi',
        contribution: 1.8,
      },
      { feature: 'amount_diff', label: 'Chênh lệch so với số tiền lệnh trước', contribution: 0.6 },
      { feature: 'time_delta_seconds', label: 'Thời gian kể từ lệnh trước', contribution: 0.4 },
    ];
    const t = await fixture.transfer({ from, to, at });
    await q('BEGIN');
    try {
      await q(
        `INSERT INTO risk_decisions(transfer_id,event_id,rule_set_version,rule_score,feature_snapshot,
          ml_model_id,ml_probability,ml_top_features)
        VALUES($1,$2,7,$3,'{}'::jsonb,$4,0.5,$5::jsonb)`,
        [t.id, randomUUID(), score, ML_MODEL, JSON.stringify(top)],
      );
      await q(
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,created_at,source,
          ml_model_id,ml_probability,ml_threshold,ml_top_features,ml_mark_hours)
        VALUES($1,$3,$4,7,$2,'MODEL',$5,0.5,0.0031,$6::jsonb,0)`,
        [t.id, at, score, score >= 80 ? 'HIGH' : 'MEDIUM', ML_MODEL, JSON.stringify(top)],
      );
      for (const mark of marks) {
        await q(
          `INSERT INTO delayed_risk_scores(transfer_id,as_of_ms,mark_hours,model_id,probability,threshold,would_flag,
            flag_outcome,top_features,score)
          VALUES($1,$6,$2,$3,0.5,0.0031,true,'CONFIRMED',$4::jsonb,$5)`,
          [
            t.id,
            mark.hours,
            ML_MODEL,
            JSON.stringify(top),
            mark.score,
            Date.parse(at) + mark.hours * 3_600_000,
          ],
        );
      }
      await q('COMMIT');
    } catch (e) {
      await q('ROLLBACK');
      throw e;
    }
    return { id: t.id, top };
  }
  it('one score: the detail shows the score, three reasons by label only, and the score of each mark', async () => {
    const { id, top } = await seedModel('2026-10-26T01:00:00.000001Z', 78, [
      { hours: 24, score: 83 },
    ]);
    const res = await get(`/${id}`).expect(200);
    expect(res.body).toMatchObject({
      score: 78,
      riskLevel: 'MEDIUM',
      source: 'MODEL',
      ruleSetVersion: 7,
      caseState: 'OPEN',
    });
    expect(res.body.topFeatures).toEqual(
      top.map(({ label, contribution }) => ({ label, contribution })),
    );
    expect(res.body.marks).toEqual([
      { hours: 0, state: 'DONE', score: 78, level: 'MEDIUM', scoredAt: res.body.decidedAt },
      {
        hours: 24,
        state: 'DONE',
        score: 83,
        level: 'HIGH',
        scoredAt: expect.any(String),
      },
      { hours: 168, state: 'PENDING', score: null, level: null, scoredAt: null },
    ]);
    // Only the label and the size of the effect: no feature name, no value, no probability, no rule.
    expect(JSON.stringify(res.body)).not.toMatch(
      /in_out_ratio|amount_diff|time_delta_seconds|feature_snapshot|probability|ml_|"hits"|"ml"|delayedMl/,
    );
  });
  it('one score: after review the marks that were not reached are CLOSED, and the scores stay', async () => {
    const { id } = await seedModel('2026-10-26T01:30:00.000001Z', 91);
    await review(id, 'FALSE_POSITIVE').expect(200);
    const res = await get(`/${id}`).expect(200);
    expect(res.body.caseState).toBe('CLOSED_REVIEWED');
    expect(res.body.marks.map((m: { hours: number; state: string }) => [m.hours, m.state])).toEqual(
      [
        [0, 'DONE'],
        [24, 'CLOSED'],
        [168, 'CLOSED'],
      ],
    );
    expect(res.body).toMatchObject({ score: 91, riskLevel: 'HIGH' });
  });
  it('one score: every mark done closes the dossier after 7 days', async () => {
    const { id } = await seedModel('2026-10-26T01:45:00.000001Z', 60, [
      { hours: 24, score: 55 },
      { hours: 168, score: 52 },
    ]);
    const res = await get(`/${id}`).expect(200);
    expect(res.body.caseState).toBe('CLOSED_AFTER_7_DAYS');
    expect(res.body.marks.map((m: { score: number }) => m.score)).toEqual([60, 55, 52]);
  });
  it('ML M5: the list and the summary do not carry the model result', async () => {
    const id = await seed('2026-10-26T02:00:00.000001Z', false, {
      version: 3,
      probability: 0.4,
      top: [{ feature: 'in_out_ratio', label: 'x', contribution: 1 }],
    });
    const list = (await get('?limit=100').expect(200)).body as { items: Record<string, unknown>[] };
    const item = list.items.find(row => row.transferId === id);
    expect(item).toBeDefined();
    expect(item).not.toHaveProperty('ml');
    expect(JSON.stringify(list)).not.toMatch(/lgbm|probability|topFeatures/);
  });
});

describe('DBS-129/130 restricted dbs_api HTTP', () => {
  it('reads and reviews through actual runtime grants without expanding write privileges', async () => {
    const fixture = await createRolePermissionsFixture({ fraud: true });
    try {
      const id = fixture.transfers[0].id;
      // One statement: the flag and its hit (BL-223 checks both together at commit).
      const flag = flagInsert(id);
      const hit = hitInsert(id);
      await fixture.owner.query(`WITH f AS (${flag.sql} RETURNING 1) ${hit.sql}`, flag.args);
      const token = await fixture.app.issuer.token('operator', { sub: randomUUID() });
      const http = () => request(fixture.app.url);
      await http().get(ROOT).auth(token, { type: 'bearer' }).expect(200);
      const detail = await http().get(`${ROOT}/${id}`).auth(token, { type: 'bearer' }).expect(200);
      expect(detail.body.recentTransactions.length).toBeGreaterThan(0);
      // TC-FLAG-LOCK-03: the status and owner of both accounts are readable with dbs_api's own grants.
      expect(detail.body).toMatchObject({
        fromAccountStatus: expect.stringMatching(/^(ACTIVE|LOCKED)$/),
        toAccountStatus: expect.stringMatching(/^(ACTIVE|LOCKED)$/),
        sameOwner: expect.any(Boolean),
      });
      expect(detail.body).not.toHaveProperty('aiAssessment');
      await http()
        .post(`${ROOT}/${id}/review`)
        .auth(token, { type: 'bearer' })
        .send({ decision: 'FALSE_POSITIVE' })
        .expect(200);
      await expectAclDenied(fixture.api, 'UPDATE fraud_flags SET score=99 WHERE transfer_id=$1', [
        id,
      ]);
      // BL-467: the review wrote closed_by_action with dbs_api's own column grant.
      const [closed] = await fixture.owner.query(
        'SELECT closed_by_action FROM fraud_flags WHERE transfer_id=$1',
        [id],
      );
      expect(closed.closed_by_action).toBe('REVIEW');
      await expectAclDenied(fixture.api, 'DELETE FROM fraud_flags WHERE transfer_id=$1', [id]);
      await expectAclDenied(fixture.api, 'DELETE FROM risk_decisions WHERE transfer_id=$1', [id]);
      const audit = await fixture.owner.query(
        "SELECT action FROM audit_log WHERE target_id=$1 AND action IN ('fraud_flag.view','fraud_flag.review')",
        [id],
      );
      expect(audit).toHaveLength(2);
      // DBS-135: under dbs_api's real grants the review still lands under the transfer's code.
      const [chain] = await fixture.owner.query(
        `SELECT (SELECT correlation_id FROM transfers WHERE id=$1::uuid) AS transfer_code, a.correlation_id AS review_code
           FROM audit_log a WHERE a.target_id=$1::text AND a.action='fraud_flag.review'`,
        [id],
      );
      expect(chain.review_code).toBe(chain.transfer_code);
      // BL-226: the view line lands under the transfer's code too, with the real runtime grants.
      const [view] = await fixture.owner.query(
        `SELECT a.correlation_id AS view_code, a.metadata FROM audit_log a
           WHERE a.target_id=$1::text AND a.action='fraud_flag.view'`,
        [id],
      );
      expect(view.view_code).toBe(chain.transfer_code);
      expect(view.metadata).toEqual({ id: detail.headers['x-correlation-id'] });
      // BL-467: a lock for CONFIRMED_FRAUD closes a flag as ACCOUNT_LOCK under dbs_api's grants too.
      const locked = fixture.transfers[1];
      const flag2 = flagInsert(locked.id);
      const hit2 = hitInsert(locked.id);
      await fixture.owner.query(`WITH f AS (${flag2.sql} RETURNING 1) ${hit2.sql}`, flag2.args);
      await http()
        .post(`/v1/operator/accounts/${locked.fromAccountId}/lock`)
        .auth(token, { type: 'bearer' })
        .send({ reason: 'CONFIRMED_FRAUD' })
        .expect(200);
      const [byLock] = await fixture.owner.query(
        'SELECT review_status, closed_by_action FROM fraud_flags WHERE transfer_id=$1',
        [locked.id],
      );
      expect(byLock).toEqual({
        review_status: 'CONFIRMED_FRAUD',
        closed_by_action: 'ACCOUNT_LOCK',
      });
      // BL-469: the lock preview reads with dbs_api's own grants (accounts, transfers, fraud_flags).
      const [ring] = await fixture.owner.query(
        `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score)
         VALUES('PASS_THROUGH', $1::uuid[], $2::uuid[], 80) RETURNING id::text AS id`,
        [[locked.fromAccountId, locked.toAccountId], [locked.id]],
      );
      const preview = await http()
        .get(`/v1/operator/graph-alerts/${ring.id}/lock-preview`)
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(preview.body.accounts.length).toBeGreaterThan(0);
      // BL-474: conclude, unlock, reopen, conclude again, all with dbs_api's own grants (INSERT on the
      // review trail, UPDATE of the review columns of fraud_flags).
      const conclude = () =>
        http()
          .post(`/v1/operator/graph-alerts/${ring.id}/review`)
          .auth(token, { type: 'bearer' })
          .send({ status: 'REVIEWED' })
          .expect(200);
      await conclude();
      await http()
        .post(`/v1/operator/accounts/${locked.fromAccountId}/unlock`)
        .auth(token, { type: 'bearer' })
        .send({ reason: 'OPERATOR_UNLOCK' })
        .expect(200);
      const reopened = await http()
        .post(`/v1/operator/graph-alerts/${ring.id}/reopen`)
        .auth(token, { type: 'bearer' })
        .expect(200);
      expect(reopened.body.reopenedFlagTransferIds).toEqual([locked.id]);
      const [back] = await fixture.owner.query(
        'SELECT review_status, closed_by_action FROM fraud_flags WHERE transfer_id=$1',
        [locked.id],
      );
      expect(back).toEqual({ review_status: 'OPEN', closed_by_action: null });
      await conclude();
    } finally {
      await fixture.close();
    }
  });
});
