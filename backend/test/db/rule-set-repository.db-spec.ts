import { DataSource } from 'typeorm';
import { RuleSetRepository } from '@modules/risk/config/rule-set.repository';
import { RiskMetrics } from '@modules/risk/risk.metrics';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

/** A cache that never holds anything: every read goes to PostgreSQL. */
const noCache = {
  readExpiringVersion: () => Promise.resolve(null),
  serverTimeMs: () => Promise.reject(new Error('cache unavailable')),
  get: () => Promise.resolve(null),
  setIfAbsent: () => Promise.resolve(false),
  setVersionBefore: () => Promise.resolve(false),
};

const T = 0.0031014794324192227;
const H = 0.9999798270803327;
const oneScore = (highThreshold = H) => ({
  mode: 'model_only',
  thresholds: { medium: 50, high: 80 },
  model: {
    enabled: true,
    modelId: 'lgbm-v5-20261205-s20261206',
    highThreshold,
    marks: [0, 24, 168].map(hours => ({ hours, threshold: T, role: 'FLAG' })),
  },
});

/**
 * DBS-110 over the real `risk_rule_sets` table. A fresh database has versions 1 to 7; only version 7, the one score,
 * is read by the worker (ADR-21). Versions 1 to 6 stay in the table as history and are refused when read.
 */
describe('RuleSetRepository (real PostgreSQL)', () => {
  let db: TempDatabase;
  let source: DataSource;
  const q = (sql: string, args: unknown[] = []): Promise<Record<string, unknown>[]> =>
    db.runner.query(sql, args) as Promise<Record<string, unknown>[]>;
  const repository = () =>
    new RuleSetRepository({ redis: noCache, db: source, metrics: new RiskMetrics() });

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    source = await new DataSource({ type: 'postgres', url: db.url }).initialize();
  });
  afterAll(async () => {
    await source?.destroy();
    await db?.drop();
  });

  it('TC-110-01 reads the seeded current version 7: one model, three marks at one threshold, the HIGH threshold', async () => {
    const set = await repository().current();
    expect(set).toEqual({
      version: 7,
      model: {
        modelId: 'lgbm-v5-20261205-s20261206',
        highThreshold: H,
        marks: [
          { hours: 0, threshold: T, role: 'FLAG' },
          { hours: 24, threshold: T, role: 'FLAG' },
          { hours: 168, threshold: T, role: 'FLAG' },
        ],
      },
    });
  });

  it('TC-110-01 the highest version wins, and it is read as the new version', async () => {
    await q('INSERT INTO risk_rule_sets(version,config) VALUES(8,$1::jsonb)', [
      JSON.stringify(oneScore(0.99)),
    ]);
    const set = await repository().current();
    expect(set.version).toBe(8);
    expect(set.model.highThreshold).toBe(0.99);
  });

  it('TC-110-03 a stored version that cannot be used is an error naming the field', async () => {
    await q('INSERT INTO risk_rule_sets(version,config) VALUES(9,$1::jsonb)', [
      JSON.stringify({ mode: 'rule_only', thresholds: { medium: 40, high: 70 }, rules: {} }),
    ]);
    await expect(repository().current()).rejects.toThrow('Invalid risk rule set: mode');
  });

  it('TC-M10-65 a version written before the one score is history: the table keeps it, the worker refuses it', async () => {
    const rows = await q('SELECT version FROM risk_rule_sets ORDER BY version');
    expect(rows.slice(0, 7).map(r => r.version)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    const [v1] = await q('SELECT config FROM risk_rule_sets WHERE version = 1');
    expect((v1.config as { mode: string }).mode).toBe('rule_only');
  });
});
