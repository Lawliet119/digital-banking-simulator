import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Counter, register } from 'prom-client';
import { DataSource } from 'typeorm';
import { MetricsService } from '@common/metrics';
import type { EmfDocument } from '@common/metrics/emf';
import { MlModelRegistry } from '@modules/risk/ml/ml-model-registry';
import {
  ML_FEATURE_NAMES,
  ML_V3_FEATURE_NAMES,
  mlV3FeatureVector,
} from '@modules/risk/ml/ml-features';
import { installSilentRootLogger } from '../support/silent-root-logger';
import { checkLedgerInvariants } from '../support/invariants';
import { startDepositApp } from '../support/deposit-app';
import { buildRiskConsumer, eventFor, riskFixtures } from '../support/risk-consumer';
import { createTempDatabase, migrateThrough, type TempDatabase } from '../support/temp-database';

installSilentRootLogger();

/**
 * ML M4: the model runs next to the rules on real PostgreSQL, in shadow mode. A decision records what
 * the model said (`risk_decisions.ml_*`, and the fifteen features under `feature_snapshot.ml`) and
 * nothing the model says can change a score, a level or a flag. Rule set version 6 (ML M9, migration
 * 1795000035000) is the current one in a fresh database: ONE model of three marks, whose t = 0 mark is
 * advisory (the graph columns are NaN, `as_of_hours` is 0) and never opens a flag.
 */
const MODEL_ID = 'lgbm-v3-20261204';
const THRESHOLD = 0.0016464291365832246;
const OLD_SNAPSHOT_KEYS = [
  'accountAgeHours',
  'amount',
  'distinctRecipients24h',
  'fromBalanceBefore',
  'historyCount30d',
  'medianAmount30d',
  'minutesSinceReverse',
  'newRecipients1h',
  'sameOwner',
  'txCount10m',
  'txCount1h',
];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

async function counterValue(name: string, labels: Record<string, string> = {}): Promise<number> {
  const metric = register.getSingleMetric(name) as Counter | undefined;
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter(v => Object.entries(labels).every(([k, x]) => v.labels[k] === x))
    .reduce((sum, v) => sum + v.value, 0);
}

describe('ML M4 shadow scoring on PostgreSQL', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let source: DataSource;
  let fx: ReturnType<typeof riskFixtures>;
  let registry: MlModelRegistry;
  let emptyDir: string;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;
  const count = async (sql: string, args: unknown[]) =>
    (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, args))[0].n;

  /** BRD AC-9.1: a new account with 21M sends 20M to another owner: R3 + R6 = 65, MEDIUM. */
  async function flaggable() {
    const sender = await fx.customer('Trần Văn An');
    const recipient = await fx.customer('Nguyễn Thị Bình');
    await fx.deposit(sender.accounts[0], '21000000');
    const transferId = await fx.transfer(
      sender.token,
      sender.accounts[0],
      recipient.accounts[0],
      '20000000',
    );
    return { transferId, event: await eventFor(db.runner, transferId) };
  }

  /** An ordinary small transfer: no rule hits, LOW. */
  async function ordinary() {
    const sender = await fx.customer('Lê Thu Giang');
    const recipient = await fx.customer('Phạm Văn Hải');
    await fx.deposit(sender.accounts[0], '5000000');
    const transferId = await fx.transfer(
      sender.token,
      sender.accounts[0],
      recipient.accounts[0],
      '1000',
    );
    return { transferId, event: await eventFor(db.runner, transferId) };
  }

  const decisionOf = async (transferId: string) =>
    (
      await q(
        `SELECT rule_set_version, rule_score, feature_snapshot, ml_model_id, ml_probability, ml_top_features
           FROM risk_decisions WHERE transfer_id = $1`,
        [transferId],
      )
    )[0];

  beforeAll(async () => {
    db = await createTempDatabase();
    // The legacy path (versions 1 to 6, rules score and the model watches); the one score has its own specs.
    await migrateThrough(db.url, 'GraphAlertKeys1795000036000');
    app = await startDepositApp(db.url);
    fx = riskFixtures(app, await app.issuer.token('operator', { sub: randomUUID() }));
    source = await new DataSource({
      type: 'postgres',
      url: db.url,
      extra: { max: 10 },
    }).initialize();
    registry = MlModelRegistry.load();
    emptyDir = mkdtempSync(join(tmpdir(), 'dbs-no-models-'));
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    expect((await checkLedgerInvariants(db.runner)).violations).toEqual([]);
  });
  afterAll(async () => {
    try {
      await app?.close();
      await source?.destroy();
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
      await db?.drop();
    }
  });

  it('TC-ML4-70 a fresh database scores with version 6, whose model block names the shipped model and its three marks', async () => {
    const [row] = await q<{ version: number; config: { ml?: unknown; model: unknown } }>(
      'SELECT version, config FROM risk_rule_sets ORDER BY version DESC LIMIT 1',
    );
    expect(row.version).toBe(6);
    expect(row.config.ml).toBeUndefined();
    expect(row.config.model).toEqual({
      enabled: true,
      modelId: MODEL_ID,
      marks: [
        { hours: 0, threshold: THRESHOLD, role: 'ADVISORY' },
        { hours: 24, threshold: 0.014607583145735136, role: 'FLAG' },
        { hours: 168, threshold: 0.014607583145735136, role: 'FLAG' },
      ],
    });
  });

  it('TC-ML4-71 a flagged transfer records the model result and the features it saw; the flag is exactly the rules flag', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await flaggable();

    await parts.consumer.handle(event);

    const decision = await decisionOf(transferId);
    expect(decision).toMatchObject({ rule_set_version: 6, rule_score: 65, ml_model_id: MODEL_ID });
    expect(decision.ml_probability).toBeGreaterThanOrEqual(0);
    expect(decision.ml_probability).toBeLessThanOrEqual(1);
    const top = decision.ml_top_features as {
      feature: string;
      label: string;
      contribution: number;
    }[];
    expect(top).toHaveLength(3);
    for (const entry of top) {
      expect(ML_V3_FEATURE_NAMES).toContain(entry.feature);
      expect(entry.label.length).toBeGreaterThan(3);
      expect(Number.isFinite(entry.contribution)).toBe(true);
    }

    // The snapshot keeps the eleven keys of the rules and adds the fifteen ML features under `ml`.
    const snapshot = decision.feature_snapshot as Record<string, unknown>;
    expect(Object.keys(snapshot).sort()).toEqual([...OLD_SNAPSHOT_KEYS, 'ml'].sort());
    const saved = snapshot.ml as Record<string, number>;
    expect(Object.keys(saved).sort()).toEqual([...ML_FEATURE_NAMES].sort());
    expect(JSON.stringify(snapshot)).not.toMatch(UUID);
    // What was saved is what the model saw: the features of this transfer, and the probability of those features.
    expect(saved).toEqual(await parts.provider.extractMl(event as never));
    const model = registry.get(MODEL_ID)!;
    // At t = 0 the model sees the graph columns as NaN and as_of_hours 0.
    expect(model.probability(mlV3FeatureVector(saved as never, null, 0))).toBe(
      decision.ml_probability,
    );

    // The flag and its hits are the rules': same score, same level, nothing from the model.
    expect(
      await q(
        'SELECT score, risk_level, rule_set_version FROM fraud_flags WHERE transfer_id = $1',
        [transferId],
      ),
    ).toEqual([{ score: 65, risk_level: 'MEDIUM', rule_set_version: 6 }]);
    expect(
      (
        await q<{ rule_id: string }>(
          'SELECT rule_id FROM fraud_rule_hits WHERE transfer_id = $1 ORDER BY rule_id',
          [transferId],
        )
      ).map(r => r.rule_id),
    ).toEqual(['R3', 'R6']);
  });

  it('TC-ML4-72 shadow never creates a flag: a LOW transfer gets a model result and no flag, and "would flag" is counted from the probability', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await ordinary();
    const before = await counterValue('risk_ml_shadow_would_flag_total');

    await parts.consumer.handle(event);

    const decision = await decisionOf(transferId);
    expect(decision).toMatchObject({ rule_score: 0, ml_model_id: MODEL_ID });
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(0);
    expect(await count('fraud_rule_hits WHERE transfer_id = $1', [transferId])).toBe(0);
    const expected = (decision.ml_probability as number) >= THRESHOLD ? 1 : 0;
    expect((await counterValue('risk_ml_shadow_would_flag_total')) - before).toBe(expected);
  });

  it('TC-ML4-73 with the model off the same kind of transfer is decided the same way, with no model columns and no ml key', async () => {
    const off = buildRiskConsumer(source); // no registry: the model never runs
    const { transferId, event } = await flaggable();
    await off.consumer.handle(event);
    const decision = await decisionOf(transferId);
    expect(decision).toMatchObject({
      rule_score: 65,
      ml_model_id: null,
      ml_probability: null,
      ml_top_features: null,
    });
    expect(Object.keys(decision.feature_snapshot as object).sort()).toEqual(OLD_SNAPSHOT_KEYS);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
  });

  it('TC-ML4-74 a model the build does not have never holds back a rule flag: no model result, a "model_missing" count, the flag written', async () => {
    const parts = buildRiskConsumer(source, { models: MlModelRegistry.load(emptyDir) });
    const { transferId, event } = await flaggable();
    const before = await counterValue('risk_ml_error_total', { reason: 'model_missing' });

    await parts.consumer.handle(event);

    expect(await decisionOf(transferId)).toMatchObject({
      rule_score: 65,
      ml_model_id: null,
      ml_probability: null,
      ml_top_features: null,
    });
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
    expect((await counterValue('risk_ml_error_total', { reason: 'model_missing' })) - before).toBe(
      1,
    );
  });

  it('TC-ML4-75 a failure while reading the ML features never holds back a rule flag either: "failed" is counted, the flag is written', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    jest.spyOn(parts.provider, 'extractMl').mockRejectedValue(new Error('connection lost'));
    const { transferId, event } = await flaggable();
    const before = await counterValue('risk_ml_error_total', { reason: 'failed' });

    await parts.consumer.handle(event);

    const decision = await decisionOf(transferId);
    expect(decision).toMatchObject({ rule_score: 65, ml_model_id: null });
    expect(Object.keys(decision.feature_snapshot as object).sort()).toEqual(OLD_SNAPSHOT_KEYS);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(1);
    expect((await counterValue('risk_ml_error_total', { reason: 'failed' })) - before).toBe(1);
  });

  it('TC-ML4-76 inference is measured as risk_ml_inference_ms, far under 5 ms, with no personal data in the line', async () => {
    const docs: EmfDocument[] = [];
    const metrics = new MetricsService(
      { enabled: true, flushMs: 600_000 },
      { role: 'worker' } as never,
      doc => docs.push(doc),
    );
    await metrics.start();
    const parts = buildRiskConsumer(source, { models: registry, metrics });
    const { transferId, event } = await flaggable();

    await parts.consumer.handle(event);
    await metrics.flush();

    const lines = docs.filter(d =>
      d._aws.CloudWatchMetrics[0].Metrics.some(m => m.Name === 'risk_ml_inference_ms'),
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]._aws.CloudWatchMetrics[0].Dimensions).toEqual([['Role']]);
    const samples = lines[0].risk_ml_inference_ms as number[];
    expect(samples).toHaveLength(1);
    expect(samples[0]).toBeLessThanOrEqual(5); // gate: model < 5 ms per transfer
    const text = JSON.stringify(lines);
    expect(text).not.toMatch(UUID);
    expect(text).not.toContain(transferId);
    expect(text).not.toContain('20000000');
  });

  it('TC-ML4-77 a duplicate delivery adds neither a second decision nor a second model sample', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await flaggable();
    await parts.consumer.handle(event);
    const before = await counterValue('risk_ml_shadow_would_flag_total');
    await parts.consumer.handle({ ...event, eventId: randomUUID() });
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(await counterValue('risk_ml_shadow_would_flag_total')).toBe(before);
  });

  describe('the ml_* columns accept a whole model result or none, and nothing else', () => {
    let transferId: string;
    const GOOD_TOP = JSON.stringify([
      { feature: 'in_out_ratio', label: 'x', contribution: 1.5 },
      { feature: 'amount_diff', label: 'y', contribution: -0.5 },
    ]);

    beforeAll(async () => {
      transferId = (await ordinary()).transferId;
    });

    /** Inserts one decision inside a savepoint and reports the constraint it broke, or `ok`. */
    async function insertMl(model: unknown, probability: unknown, top: unknown): Promise<string> {
      await db.runner.startTransaction();
      try {
        await db.runner.query(
          `INSERT INTO risk_decisions
             (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot,
              ml_model_id, ml_probability, ml_top_features)
           VALUES ($1, $2, 3, 0, '{}'::jsonb, $3, $4::float8, $5::jsonb)`,
          [transferId, randomUUID(), model, probability, top],
        );
        return 'ok';
      } catch (error) {
        const driver = (error as { driverError?: { code?: string; constraint?: string } })
          .driverError;
        return `${driver?.code}:${driver?.constraint}`;
      } finally {
        await db.runner.rollbackTransaction();
      }
    }

    it('TC-ML4-78 accepts all three set, or all three NULL', async () => {
      expect(await insertMl(MODEL_ID, 0.5, GOOD_TOP)).toBe('ok');
      expect(await insertMl(null, null, null)).toBe('ok');
      expect(await insertMl(MODEL_ID, 0, GOOD_TOP)).toBe('ok');
      expect(await insertMl(MODEL_ID, 1, GOOD_TOP)).toBe('ok');
    });

    it('TC-ML4-79 refuses a partial result, a probability outside [0, 1] (NaN included), and malformed features or ids', async () => {
      const allOrNone = '23514:risk_decisions_ml_all_or_none';
      expect(await insertMl(MODEL_ID, null, null)).toBe(allOrNone);
      expect(await insertMl(null, 0.5, null)).toBe(allOrNone);
      expect(await insertMl(null, null, GOOD_TOP)).toBe(allOrNone);
      expect(await insertMl(MODEL_ID, 0.5, null)).toBe(allOrNone);
      expect(await insertMl(MODEL_ID, 1.0001, GOOD_TOP)).toBe(
        '23514:risk_decisions_ml_probability_check',
      );
      expect(await insertMl(MODEL_ID, -0.0001, GOOD_TOP)).toBe(
        '23514:risk_decisions_ml_probability_check',
      );
      expect(await insertMl(MODEL_ID, 'NaN', GOOD_TOP)).toBe(
        '23514:risk_decisions_ml_probability_check',
      );
      expect(await insertMl(MODEL_ID, 'Infinity', GOOD_TOP)).toBe(
        '23514:risk_decisions_ml_probability_check',
      );
      expect(await insertMl(MODEL_ID, 0.5, '{}')).toBe(
        '23514:risk_decisions_ml_top_features_check',
      );
      expect(await insertMl(MODEL_ID, 0.5, '[]')).toBe(
        '23514:risk_decisions_ml_top_features_check',
      );
      expect(await insertMl(MODEL_ID, 0.5, JSON.stringify([1, 2, 3, 4]))).toBe(
        '23514:risk_decisions_ml_top_features_check',
      );
      expect(await insertMl('LGBM V1', 0.5, GOOD_TOP)).toBe(
        '23514:risk_decisions_ml_model_id_check',
      );
      expect(await insertMl('../models/x', 0.5, GOOD_TOP)).toBe(
        '23514:risk_decisions_ml_model_id_check',
      );
    });

    it('TC-ML4-80 a recorded model result cannot be changed: the table is append-only', async () => {
      const parts = buildRiskConsumer(source, { models: registry });
      const { transferId: recorded, event } = await flaggable();
      await parts.consumer.handle(event);
      await expect(
        q('UPDATE risk_decisions SET ml_probability = 0 WHERE transfer_id = $1', [recorded]),
      ).rejects.toThrow(/append-only/);
      await expect(
        q('UPDATE risk_decisions SET ml_model_id = NULL WHERE transfer_id = $1', [recorded]),
      ).rejects.toThrow(/append-only/);
    });
  });
});
