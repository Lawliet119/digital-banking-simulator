import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { ErrorCode } from '@common/errors/error-code.enum';
import { startRiskConfigApp, type RiskConfigApp } from '../support/risk-config-app';

/**
 * Maker-checker for a new risk configuration (ADR-22), through real JWT/HTTP/PostgreSQL with
 * FOUR_EYES_RISK_CONFIG on: an admin files a configuration, another admin approves it and only then it
 * becomes a version; the maker cannot decide, a request is decided once, an operator cannot reach it.
 */
describe('Maker-checker for risk configuration versions', () => {
  let fixture: RiskConfigApp;
  let maker: string, checker: string, operator: string;
  let checkerId: string;
  let seed: Record<string, unknown>;
  const root = '/v1/admin/risk-config';
  const q = (sql: string, args: unknown[] = []) => fixture.db.runner.query(sql, args);
  const file = (config: unknown, token = maker) =>
    request(fixture.url).post(`${root}/versions`).auth(token, { type: 'bearer' }).send({ config });
  const decide = (id: string, verb: 'approve' | 'reject', token = checker) =>
    request(fixture.url).post(`${root}/approvals/${id}/${verb}`).auth(token, { type: 'bearer' });
  const versions = async () =>
    ((await q('SELECT count(*)::int AS n FROM risk_rule_sets')) as { n: number }[])[0].n;
  const userIdOf = async (sub: string) =>
    ((await q('SELECT id FROM users WHERE cognito_sub=$1', [sub])) as { id: string }[])[0].id;
  /** The configuration is fixed by the shipped model, so each test files it as its own admin. */
  const newAdmin = async () => {
    const sub = randomUUID();
    const token = await fixture.issuer.token('admin', { sub });
    await request(fixture.url).get(root).auth(token, { type: 'bearer' }).expect(200);
    return { token, id: await userIdOf(sub) };
  };

  beforeAll(async () => {
    fixture = await startRiskConfigApp({ fourEyes: true });
    const makerSub = randomUUID(),
      checkerSub = randomUUID();
    maker = await fixture.issuer.token('admin', { sub: makerSub });
    checker = await fixture.issuer.token('admin', { sub: checkerSub });
    operator = await fixture.issuer.token('operator', { sub: randomUUID() });
    const [row] = (await q('SELECT config FROM risk_rule_sets WHERE version=7')) as {
      config: Record<string, unknown>;
    }[];
    seed = structuredClone(row.config);
    delete seed.rules;
    for (const token of [maker, checker]) {
      await request(fixture.url).get(root).auth(token, { type: 'bearer' }).expect(200);
    }
    checkerId = await userIdOf(checkerSub);
  });
  afterAll(async () => {
    await fixture?.close();
  });

  it('RC-01 a new version is filed (202), nothing is in force until a second admin approves it', async () => {
    const before = await versions();
    const author = await newAdmin();
    const filed = await file(seed, author.token).expect(202);
    expect(filed.body).toEqual({ status: 'PENDING_APPROVAL', approvalId: expect.any(String) });
    expect(await versions()).toBe(before);
    expect(
      (await request(fixture.url).get(root).auth(maker, { type: 'bearer' })).body.version,
    ).toBe(before);

    const listed = await request(fixture.url)
      .get(`${root}/approvals`)
      .auth(checker, { type: 'bearer' })
      .expect(200);
    expect(listed.body.items[0]).toMatchObject({
      id: filed.body.approvalId,
      status: 'PENDING',
      mine: false,
      version: null,
    });

    const approved = await decide(filed.body.approvalId, 'approve').expect(200);
    expect(approved.body).toEqual({
      approvalId: filed.body.approvalId,
      status: 'APPROVED',
      version: before + 1,
    });
    const [version] = (await q('SELECT config, created_by FROM risk_rule_sets WHERE version=$1', [
      before + 1,
    ])) as { config: unknown; created_by: string }[];
    expect(version.config).toEqual(seed);
    expect(version.created_by).toBe(author.id); // the maker is the author
    expect(
      await q(
        `SELECT actor_user_id, action FROM audit_log
         WHERE action IN ('risk_config.request','risk_config.create','risk_config.approve')
           AND (target_id = $1 OR target_id = $2) ORDER BY id`,
        [filed.body.approvalId, String(before + 1)],
      ),
    ).toEqual([
      { actor_user_id: author.id, action: 'risk_config.request' },
      { actor_user_id: checkerId, action: 'risk_config.create' },
      { actor_user_id: checkerId, action: 'risk_config.approve' },
    ]);
  });

  it('RC-02 the maker cannot decide their own request: 422 in the service, refused by the database too', async () => {
    const writer = await newAdmin();
    const filed = await file(seed, writer.token).expect(202);
    for (const verb of ['approve', 'reject'] as const) {
      const refused = await decide(filed.body.approvalId, verb, writer.token).expect(422);
      expect(refused.body.errorCode).toBe(ErrorCode.APPROVAL_SELF_DECISION);
    }
    await expect(
      q(
        `UPDATE approval_requests SET status='APPROVED', checker_user_id=maker_user_id, decided_at=now()
         WHERE id=$1`,
        [filed.body.approvalId],
      ),
    ).rejects.toThrow(/approval_requests_four_eyes/);
    const [row] = (await q('SELECT status FROM approval_requests WHERE id=$1', [
      filed.body.approvalId,
    ])) as { status: string }[];
    expect(row.status).toBe('PENDING');
  });

  it('RC-03 a request is decided once: a second decision answers 409 and writes nothing', async () => {
    const writer = await newAdmin();
    const filed = await file(seed, writer.token).expect(202);
    const before = await versions();
    await decide(filed.body.approvalId, 'reject').expect(200);
    expect(await versions()).toBe(before);
    for (const verb of ['approve', 'reject'] as const) {
      const again = await decide(filed.body.approvalId, verb).expect(409);
      expect(again.body.errorCode).toBe(ErrorCode.APPROVAL_ALREADY_DECIDED);
    }
    expect(await versions()).toBe(before);
  });

  it('RC-04 two checkers approving at once write exactly one version', async () => {
    const writer = await newAdmin();
    const filed = await file(seed, writer.token).expect(202);
    const other = await fixture.issuer.token('admin', { sub: randomUUID() });
    const before = await versions();
    const results = await Promise.all([
      decide(filed.body.approvalId, 'approve'),
      decide(filed.body.approvalId, 'approve', other),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await versions()).toBe(before + 1);
  });

  it('RC-05 the same admin sending the same configuration again gets the same request, not a second one', async () => {
    const writer = await newAdmin();
    const first = await file(seed, writer.token).expect(202);
    const again = await file(seed, writer.token).expect(202);
    expect(again.body.approvalId).toBe(first.body.approvalId);
    expect(
      await q(
        "SELECT count(*)::int AS n FROM approval_requests WHERE kind='RISK_CONFIG' AND id=$1",
        [first.body.approvalId],
      ),
    ).toEqual([{ n: 1 }]);
    expect(
      await q(
        "SELECT count(*)::int AS n FROM audit_log WHERE action='risk_config.request' AND target_id=$1",
        [first.body.approvalId],
      ),
    ).toEqual([{ n: 1 }]);
  });

  it('RC-06 a refused configuration is never filed; an operator reaches neither the queue nor the decision', async () => {
    const before = (await q('SELECT count(*)::int AS n FROM approval_requests')) as { n: number }[];
    const bad = structuredClone(seed);
    bad.mode = 'rules_with_external_ai';
    await file(bad).expect(400);
    expect(await q('SELECT count(*)::int AS n FROM approval_requests')).toEqual(before);

    const writer = await newAdmin();
    const filed = await file(seed, writer.token).expect(202);
    await request(fixture.url)
      .get(`${root}/approvals`)
      .auth(operator, { type: 'bearer' })
      .expect(403);
    await decide(filed.body.approvalId, 'approve', operator).expect(403);
    // The operator queue does not know a configuration request.
    await request(fixture.url)
      .post(`/v1/operator/approvals/${filed.body.approvalId}/approve`)
      .auth(operator, { type: 'bearer' })
      .expect(404);
    await decide(randomUUID(), 'approve').expect(404);
  });
});
