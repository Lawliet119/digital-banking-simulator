import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { startRiskConfigApp, type RiskConfigApp } from '../support/risk-config-app';

interface TestConfig {
  mode: string;
  thresholds: Record<string, number>;
  rules: Record<string, Record<string, unknown>>;
  ai?: Record<string, unknown>;
  ml?: Record<string, unknown>;
}

/** A block of the former external AI scoring: no version may carry it any more. */
const AI = {
  provider: 'openai',
  model: 'gpt-6-luna',
  rubric: 'Assess synthetic transaction features for operator review.',
  threshold: 0.8,
  weight: 30,
};

describe('DBS-160 versioned risk configuration over real HTTP', () => {
  let fixture: RiskConfigApp;
  let admin: string;
  let operator: string;
  let customer: string;
  let adminSub: string;
  let seed: TestConfig;
  const root = '/v1/admin/risk-config';

  beforeAll(async () => {
    fixture = await startRiskConfigApp();
    adminSub = randomUUID();
    admin = await fixture.issuer.token('admin', { sub: adminSub });
    operator = await fixture.issuer.token('operator', { sub: randomUUID() });
    customer = await fixture.issuer.token('customer', { sub: randomUUID() });
    const [row] = (await fixture.db.runner.query(
      'SELECT config FROM risk_rule_sets WHERE version=2',
    )) as { config: TestConfig }[];
    seed = row.config;
  });

  afterAll(async () => {
    await fixture?.close();
  });

  // Migrations seed v1 (original), v2 (tuned v4 rules), v3 (v2 + t=0 shadow ML), v4 (v3 + 24h delayed
  // shadow ML v2), v5 (v4 with the delayed ML live) and v6 (one model of three marks, ML M9): version 6 is the
  // current one in a fresh database.
  it('admin reads the seeded current version and immutable history', async () => {
    const current = await request(fixture.url)
      .get(root)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(current.body.version).toBe(6);
    expect(current.body.config.mode).toBe('rule_only');
    expect(current.body.createdBy).toBeNull();
    const detail = await request(fixture.url)
      .get(`${root}/versions/6`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(detail.body).toEqual(current.body);
    const list = await request(fixture.url)
      .get(`${root}/versions`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(list.body.items.map((item: { version: number }) => item.version)).toEqual([
      6, 5, 4, 3, 2, 1,
    ]);
    expect(list.body.items[0]).toEqual(current.body);
    expect(list.body.nextBefore).toBeNull();
  });

  it('only admin can read or create configurations', async () => {
    const unauthenticated = await request(fixture.url).get(root).expect(401);
    expect(unauthenticated.body.errorCode).toBe('UNAUTHENTICATED');
    for (const token of [operator, customer]) {
      const denied = await request(fixture.url)
        .get(root)
        .auth(token, { type: 'bearer' })
        .expect(403);
      expect(denied.body.errorCode).toBe('FORBIDDEN');
      await request(fixture.url)
        .post(`${root}/versions`)
        .auth(token, { type: 'bearer' })
        .send({ config: seed })
        .expect(403);
    }
    expect(await fixture.db.runner.query('SELECT count(*)::int AS n FROM risk_rule_sets')).toEqual([
      { n: 6 },
    ]);
  });

  it('creates immutable versions with the authenticated actor and atomic audit', async () => {
    const config = structuredClone(seed);
    const created = await request(fixture.url)
      .post(`${root}/versions`)
      .auth(admin, { type: 'bearer' })
      .send({ config })
      .expect(201);
    expect(created.body.version).toBe(7);
    expect(created.body.config).toEqual(config);
    const [actor] = (await fixture.db.runner.query('SELECT id FROM users WHERE cognito_sub=$1', [
      adminSub,
    ])) as { id: string }[];
    expect(created.body.createdBy).toBe(actor.id);
    const [audit] = (await fixture.db.runner.query(
      `SELECT actor_user_id,actor_role,action,target_type,target_id,metadata
       FROM audit_log WHERE action='risk_config.create' AND target_id='7'`,
    )) as {
      actor_user_id: string;
      actor_role: string;
      action: string;
      target_type: string;
      target_id: string;
      metadata: Record<string, unknown>;
    }[];
    expect(audit).toMatchObject({
      actor_user_id: actor.id,
      actor_role: 'admin',
      action: 'risk_config.create',
      target_type: 'risk_rule_set',
      target_id: '7',
    });
    expect(JSON.stringify(audit.metadata)).not.toContain(AI.rubric);
    const page = await request(fixture.url)
      .get(`${root}/versions?limit=1`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(page.body.items[0].version).toBe(7);
    expect(page.body.nextBefore).toBe(7);
    const next = await request(fixture.url)
      .get(`${root}/versions?limit=1&before=7`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(next.body.items[0].version).toBe(6);
    expect(next.body.nextBefore).toBe(6);
    await request(fixture.url)
      .put(`${root}/versions/1`)
      .auth(admin, { type: 'bearer' })
      .expect(404);
    await request(fixture.url)
      .delete(`${root}/versions/1`)
      .auth(admin, { type: 'bearer' })
      .expect(404);
  });

  it('rejects malformed versions, pagination and every invalid rule without writing', async () => {
    for (const path of [
      `${root}/versions/0`,
      `${root}/versions/01`,
      `${root}/versions/2147483648`,
      `${root}/versions?limit=0`,
      `${root}/versions?before=-1`,
      `${root}/versions?extra=value`,
    ]) {
      await request(fixture.url).get(path).auth(admin, { type: 'bearer' }).expect(400);
    }
    await request(fixture.url)
      .get(`${root}/versions/2147483647`)
      .auth(admin, { type: 'bearer' })
      .expect(404);
    const bad: TestConfig[] = [];
    const wrong = (change: (config: TestConfig) => void) => {
      const config = structuredClone(seed);
      change(config);
      bad.push(config);
    };
    wrong(c => (c.mode = 'unknown'));
    wrong(c => (c.thresholds.high = c.thresholds.medium));
    wrong(c => (c.rules.R1.windowMinutes = 11));
    wrong(c => (c.rules.R2.minHistory = 4));
    wrong(c => (c.rules.R3.maxAccountAgeHoursExclusive = 0));
    wrong(c => (c.rules.R4.reverseWindowMinutes = 61));
    wrong(c => (c.rules.R5.windowMinutes = 59));
    wrong(c => (c.rules.R6.minBalance = '0'));
    wrong(c => (c.rules.R5.sameOwnerExempt = false));
    wrong(c => (c.rules.R1.weight = 2_147_483_647));
    wrong(c => (c.rules.R1.extra = 'unexpected'));
    // BL-188: every value a rule would throw on is refused before the write.
    wrong(c => (c.rules.R2.historyDays = 29));
    wrong(c => (c.rules.R2.medianMultiplier = 2.005));
    wrong(c => (c.rules.R3.minAmountExclusive = 10_000_000));
    wrong(c => (c.rules.R3.minAmountExclusive = 'abc'));
    wrong(c => (c.rules.R3.maxAccountAgeHoursExclusive = 87_601));
    wrong(c => (c.rules.R4.reverseWindowMinutes = 0));
    wrong(c => (c.rules.R4.reverseWindowMinutes = 30.5));
    wrong(c => (c.rules.R5.noveltyDays = 7));
    wrong(c => (c.rules.R6.minBalancePercent = 0));
    wrong(c => (c.rules.R6.minBalancePercent = 101));
    wrong(c => (c.rules.R6.minBalancePercent = 90.5));
    wrong(c => (c.rules.R6.minBalance = 1_000_000));
    wrong(c => {
      c.rules.R3.enabled = false; // switching a rule off does not excuse a broken value
      c.rules.R3.minAmountExclusive = 10_000_000;
    });
    // Scoring is the six rules only: an `ai` block and the AI mode are refused, whatever they hold.
    wrong(c => (c.ai = { ...AI }));
    wrong(c => {
      c.mode = 'rules_with_external_ai';
      c.ai = { ...AI };
    });
    wrong(c => (c.mode = 'rules_with_external_ai'));
    const [before] = (await fixture.db.runner.query(
      'SELECT count(*)::int AS n FROM risk_rule_sets',
    )) as { n: number }[];
    for (const config of bad) {
      const response = await request(fixture.url)
        .post(`${root}/versions`)
        .auth(admin, { type: 'bearer' })
        .send({ config })
        .expect(400);
      expect(JSON.stringify(response.body)).not.toContain(AI.rubric);
    }
    const [after] = (await fixture.db.runner.query(
      'SELECT count(*)::int AS n FROM risk_rule_sets',
    )) as { n: number }[];
    expect(after.n).toBe(before.n);
  });

  it('accepts a version with mode rule_only or without mode', async () => {
    for (const withMode of [true, false]) {
      const config = structuredClone(seed) as Partial<typeof seed>;
      if (!withMode) delete config.mode;
      const response = await request(fixture.url)
        .post(`${root}/versions`)
        .auth(admin, { type: 'bearer' })
        .send({ config })
        .expect(201);
      expect(response.body.config.ai).toBeUndefined();
    }
  });

  it('serializes concurrent creates and rolls back a version when audit fails', async () => {
    const [before] = (await fixture.db.runner.query(
      'SELECT max(version)::int AS n FROM risk_rule_sets',
    )) as { n: number }[];
    const make = () =>
      request(fixture.url)
        .post(`${root}/versions`)
        .auth(admin, { type: 'bearer' })
        .send({ config: seed });
    const results = await Promise.all([make(), make()]);
    expect(results.map(result => result.status)).toEqual([201, 201]);
    expect(results.map(result => Number(result.body.version)).sort((a, b) => a - b)).toEqual([
      before.n + 1,
      before.n + 2,
    ]);
    await fixture.db.runner.query('REVOKE INSERT ON audit_log FROM dbs_api');
    try {
      await make().expect(500);
    } finally {
      await fixture.db.runner.query('GRANT INSERT ON audit_log TO dbs_api');
    }
    const [after] = (await fixture.db.runner.query(
      'SELECT max(version)::int AS n FROM risk_rule_sets',
    )) as { n: number }[];
    expect(after.n).toBe(before.n + 2);
  });

  it('holds a transaction-scoped writer lock until commit before choosing the next version', async () => {
    const runner = fixture.db.runner;
    const dataSource = fixture.app.get(DataSource);
    const [before] = (await runner.query('SELECT max(version)::int AS n FROM risk_rule_sets')) as {
      n: number;
    }[];
    await runner.startTransaction();
    let pending: Promise<request.Response> | undefined;
    try {
      await runner.query('SELECT pg_advisory_xact_lock(20261110, 160)');
      await runner.query(
        'INSERT INTO risk_rule_sets(version,config,created_by) VALUES($1,$2::jsonb,NULL)',
        [before.n + 1, JSON.stringify(seed)],
      );
      pending = request(fixture.url)
        .post(`${root}/versions`)
        .auth(admin, { type: 'bearer' })
        .send({ config: seed })
        .then(response => response);
      const deadline = Date.now() + 1500;
      let waiting = false;
      while (Date.now() < deadline) {
        const [row] = await dataSource.query<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname=current_database() AND wait_event='advisory'
             AND query LIKE '%pg_advisory_xact_lock%'`,
        );
        if (row.n > 0) {
          waiting = true;
          break;
        }
        await delay(10);
      }
      expect(waiting).toBe(true);
      await runner.commitTransaction();
      const result = await pending;
      expect(result.status).toBe(201);
      expect(result.body.version).toBe(before.n + 2);
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await pending?.catch(() => undefined);
    }
  });
});
