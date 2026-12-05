import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DataSource } from 'typeorm';
import request from 'supertest';
import { startRiskConfigApp, type RiskConfigApp } from '../support/risk-config-app';

interface TestConfig {
  mode?: string;
  thresholds: Record<string, number>;
  model: {
    enabled: boolean;
    modelId: string;
    highThreshold: number;
    marks: { hours: number; threshold: number; role: string; extra?: unknown }[];
  };
  rules?: Record<string, unknown>;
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
      'SELECT config FROM risk_rule_sets WHERE version=7',
    )) as { config: TestConfig }[];
    // The write boundary takes the one-score keys only; the stored row of v7 also carries the switched-off rules.
    seed = structuredClone(row.config);
    delete seed.rules;
  });

  afterAll(async () => {
    await fixture?.close();
  });

  // Migrations seed v1 to v6 (history, refused by the parser) and v7 (the one score, ML M10): version 7 is the
  // current one in a fresh database.
  it('admin reads the seeded current version and immutable history', async () => {
    const current = await request(fixture.url)
      .get(root)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(current.body.version).toBe(7);
    expect(current.body.config.mode).toBe('model_only');
    expect(current.body.createdBy).toBeNull();
    const detail = await request(fixture.url)
      .get(`${root}/versions/7`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(detail.body).toEqual(current.body);
    const list = await request(fixture.url)
      .get(`${root}/versions`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(list.body.items.map((item: { version: number }) => item.version)).toEqual([
      7, 6, 5, 4, 3, 2, 1,
    ]);
    expect(list.body.items[0]).toEqual(current.body);
    expect(list.body.nextBefore).toBeNull();
  });

  it('lists the shipped models and marks the one the latest rule set scores with', async () => {
    const response = await request(fixture.url)
      .get(`${root}/ml-models`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    const { active, models, stats, ruleSetVersion } = response.body;
    expect(ruleSetVersion).toBe(7);
    expect(active).toMatchObject({
      ruleSetVersion: 7,
      modelId: seed.model.modelId,
      threshold: seed.model.marks[0].threshold,
      highThreshold: seed.model.highThreshold,
    });
    expect(
      models
        .filter((m: { active: boolean }) => m.active)
        .map((m: { modelId: string }) => m.modelId),
    ).toEqual([seed.model.modelId]);
    expect(stats).toEqual({ scoredDecisions: 0, modelFlagCount: 0, markScoreCount: 0 });
    expect(JSON.stringify(response.body)).not.toMatch(/shadow|activeDelayed|wouldFlag/);
    await request(fixture.url)
      .get(`${root}/ml-models`)
      .auth(operator, { type: 'bearer' })
      .expect(403);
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
      { n: 7 },
    ]);
  });

  it('creates immutable versions with the authenticated actor and atomic audit', async () => {
    const config = structuredClone(seed);
    const created = await request(fixture.url)
      .post(`${root}/versions`)
      .auth(admin, { type: 'bearer' })
      .send({ config })
      .expect(201);
    expect(created.body.version).toBe(8);
    expect(created.body.config).toEqual(config);
    const [actor] = (await fixture.db.runner.query('SELECT id FROM users WHERE cognito_sub=$1', [
      adminSub,
    ])) as { id: string }[];
    expect(created.body.createdBy).toBe(actor.id);
    const [audit] = (await fixture.db.runner.query(
      `SELECT actor_user_id,actor_role,action,target_type,target_id,metadata
       FROM audit_log WHERE action='risk_config.create' AND target_id='8'`,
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
      target_id: '8',
    });
    expect(JSON.stringify(audit.metadata)).not.toContain(AI.rubric);
    const page = await request(fixture.url)
      .get(`${root}/versions?limit=1`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(page.body.items[0].version).toBe(8);
    expect(page.body.nextBefore).toBe(8);
    const next = await request(fixture.url)
      .get(`${root}/versions?limit=1&before=8`)
      .auth(admin, { type: 'bearer' })
      .expect(200);
    expect(next.body.items[0].version).toBe(7);
    expect(next.body.nextBefore).toBe(7);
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
    wrong(c => (c.mode = 'rule_only'));
    wrong(c => (c.thresholds.high = c.thresholds.medium));
    wrong(c => (c.thresholds.medium = 40));
    wrong(c => (c.thresholds.high = 90));
    wrong(c => (c.model.enabled = false));
    wrong(c => (c.model.modelId = 'no-such-model'));
    wrong(c => (c.model.modelId = '../etc'));
    wrong(c => (c.model.highThreshold = c.model.marks[0].threshold));
    wrong(c => (c.model.highThreshold = 1));
    wrong(c => (c.model.marks[1].threshold = 0.5));
    wrong(c => (c.model.marks[0].threshold = 0));
    wrong(c => (c.model.marks[0].hours = 1));
    wrong(c => (c.model.marks[2].role = 'SHADOW'));
    wrong(c => (c.model.marks[0].extra = 'unexpected'));
    wrong(c => c.model.marks.pop());
    // The six rules, the shadow blocks and the external AI are gone: no version may carry them.
    wrong(c => (c.rules = {}));
    wrong(c => (c.ml = { enabled: true }));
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

  it('refuses a version without mode, and accepts the one-score configuration', async () => {
    const config = structuredClone(seed);
    delete config.mode;
    await request(fixture.url)
      .post(`${root}/versions`)
      .auth(admin, { type: 'bearer' })
      .send({ config })
      .expect(400);
    const response = await request(fixture.url)
      .post(`${root}/versions`)
      .auth(admin, { type: 'bearer' })
      .send({ config: seed })
      .expect(201);
    expect(response.body.config.mode).toBe('model_only');
    expect(response.body.config.ai).toBeUndefined();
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
