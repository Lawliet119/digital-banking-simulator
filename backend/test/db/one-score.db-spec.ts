import { randomUUID } from 'node:crypto';
import { TransferFixture } from '../support/transfer-facts-fixture';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';

/**
 * ML M10, the one score on real PostgreSQL: rule set 7 (`mode: 'model_only'`), `fraud_flags.source = 'MODEL'`
 * with its mark and its score of 50 to 100, the two BL-223 invariants that judge it, and a `down` that refuses
 * while the model decided anything. Its own database, because that `down` is refused while a MODEL flag exists.
 */
const MODEL = 'lgbm-v5-20261205-s20261206';
const OPEN = 0.0031014794324192227;
const HIGH = 0.9999798270803327;
const TOP = JSON.stringify([
  {
    feature: 'velocity_sum_amount_1h',
    label: 'Tổng tiền người gửi chuyển trong 1 giờ',
    contribution: 1.4,
  },
]);

describe('ML M10 one score: rule set 7 and MODEL flags', () => {
  let db: TempDatabase;
  let fixture: TransferFixture;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;

  async function transfer(): Promise<string> {
    const [a, b] = await fixture.accounts(2);
    return (await fixture.transfer({ from: a, to: b, at: new Date().toISOString() })).id;
  }
  /** The decision of t = 0 under version 7: `rule_score` is the one score of the decision. */
  const decide = (id: string, score: number, ml: boolean) =>
    q(
      `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot,
                                   ml_model_id, ml_probability, ml_top_features)
       VALUES ($1, $2, 7, $3, '{}'::jsonb, $4, $5, $6::jsonb)`,
      [id, randomUUID(), score, ml ? MODEL : null, ml ? 0.5 : null, ml ? TOP : null],
    );
  const flag = (id: string, score: number, level: string, mark: number | null, source = 'MODEL') =>
    q(
      `INSERT INTO fraud_flags (transfer_id, score, risk_level, rule_set_version, source,
                                ml_model_id, ml_probability, ml_threshold, ml_top_features, ml_mark_hours)
       VALUES ($1, $2, $3, 7, $4, $5, 0.5, $6, $7::jsonb, $8)`,
      [id, score, level, source, MODEL, OPEN, TOP, mark],
    );

  beforeAll(async () => {
    db = await createTempDatabase();
    // Through the one score only: TC-M10-38 undoes the LAST migration, which must stay this one.
    await migrateThrough(db.url, 'AddOneScoreModel1795000037000');
    fixture = new TransferFixture(db.runner);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('TC-M10-30 a fresh database has rule set 7: model_only, no rule on, one threshold at every mark, cuts 50 and 80', async () => {
    const [row] = await q<{ version: number; config: Record<string, unknown> }>(
      'SELECT version, config FROM risk_rule_sets ORDER BY version DESC LIMIT 1',
    );
    expect(row.version).toBe(7);
    expect(row.config.mode).toBe('model_only');
    expect(row.config.thresholds).toEqual({ medium: 50, high: 80 });
    const rules = row.config.rules as Record<string, { enabled: boolean; weight: number }>;
    expect(Object.values(rules).every(rule => !rule.enabled && rule.weight === 0)).toBe(true);
    expect(row.config.model).toEqual({
      enabled: true,
      modelId: MODEL,
      highThreshold: HIGH,
      marks: [
        { hours: 0, threshold: OPEN, role: 'FLAG' },
        { hours: 24, threshold: OPEN, role: 'FLAG' },
        { hours: 168, threshold: OPEN, role: 'FLAG' },
      ],
    });
  });

  it('TC-M10-31 a MODEL flag at mark 0 has the score of the decision and a level from the cut', async () => {
    const id = await transfer();
    await decide(id, 62, true);
    await flag(id, 62, 'MEDIUM', 0);
    expect(await q('SELECT 1 FROM fraud_rule_hits WHERE transfer_id = $1', [id])).toEqual([]);
    const [row] = await q(
      'SELECT score, risk_level, source, ml_mark_hours FROM fraud_flags WHERE transfer_id = $1',
      [id],
    );
    expect(row).toEqual({ score: 62, risk_level: 'MEDIUM', source: 'MODEL', ml_mark_hours: 0 });
  });

  it('TC-M10-32 a MODEL flag at mark 0 whose score differs from the decision is refused', async () => {
    const id = await transfer();
    await decide(id, 62, true);
    await expect(flag(id, 71, 'MEDIUM', 0)).rejects.toMatchObject({
      driverError: { code: '23514', constraint: 'fraud_flags_score_decision' },
    });
  });

  it('TC-M10-33 a MODEL flag at 24 h keeps the score of ITS mark, not the decision of t = 0 (which stays below 50)', async () => {
    const id = await transfer();
    await decide(id, 12, true); // t = 0: 12, no flag
    await flag(id, 83, 'HIGH', 24);
    const [row] = await q(
      'SELECT score, risk_level, ml_mark_hours FROM fraud_flags WHERE transfer_id = $1',
      [id],
    );
    expect(row).toEqual({ score: 83, risk_level: 'HIGH', ml_mark_hours: 24 });
    expect(await q('SELECT rule_score FROM risk_decisions WHERE transfer_id = $1', [id])).toEqual([
      { rule_score: 12 },
    ]);
  });

  it('TC-M10-34 the level of a MODEL flag must follow the cuts 50 and 80, in both directions', async () => {
    for (const [score, wrong] of [
      [55, 'HIGH'],
      [80, 'MEDIUM'],
      [97, 'MEDIUM'],
    ] as const) {
      const id = await transfer();
      await decide(id, 0, true);
      await expect(flag(id, score, wrong, 24)).rejects.toMatchObject({
        driverError: { code: '23514', constraint: 'fraud_flags_level_threshold' },
      });
    }
    const ok = await transfer();
    await decide(ok, 0, true);
    await flag(ok, 80, 'HIGH', 168);
  });

  it('TC-M10-35 a MODEL flag needs its evidence, its mark and a score of 50 to 100', async () => {
    const reject = async (score: number, mark: number | null) => {
      const id = await transfer();
      await decide(id, 0, true);
      await expect(flag(id, score, score >= 80 ? 'HIGH' : 'MEDIUM', mark)).rejects.toMatchObject({
        driverError: { code: '23514' },
      });
    };
    await reject(49, 24); // below the open score
    await reject(101, 24);
    await reject(60, null); // no mark
    await reject(60, 48); // not a mark
    const bare = await transfer();
    await decide(bare, 0, true);
    await expect(
      q(
        `INSERT INTO fraud_flags(transfer_id, score, risk_level, rule_set_version, source, ml_mark_hours)
         VALUES ($1, 60, 'MEDIUM', 7, 'MODEL', 24)`,
        [bare],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
  });

  it('TC-M10-36 the older sources keep their rules: a RULES flag has no mark, a delayed one is still MEDIUM and exempt from the cut', async () => {
    const rules = await transfer();
    await decide(rules, 0, false);
    await expect(
      q(
        `INSERT INTO fraud_flags(transfer_id, score, risk_level, rule_set_version, source, ml_mark_hours)
         VALUES ($1, 0, 'MEDIUM', 7, 'RULES', 24)`,
        [rules],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    const delayed = await transfer();
    await decide(delayed, 30, true);
    await flag(delayed, 30, 'MEDIUM', null, 'DELAYED_ML_V3');
  });

  it('TC-M10-37 delayed_risk_scores.score takes 0 to 100 and is null for rows written before', async () => {
    const id = await transfer();
    await decide(id, 0, true);
    const insert = (asOf: number, score: number | null) =>
      q(
        `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features, flag_outcome, mark_hours, score)
         VALUES ($1::uuid, $2::bigint, $3, 0.5, 0.1, true, '[]'::jsonb, 'NONE', 24, $4::smallint)`,
        [id, String(asOf), MODEL, score],
      );
    await insert(1_700_000_000_000, 0);
    await insert(1_700_000_000_001, 100);
    await insert(1_700_000_000_002, null);
    await expect(insert(1_700_000_000_003, 101)).rejects.toMatchObject({
      driverError: { code: '23514' },
    });
    await expect(insert(1_700_000_000_004, -1)).rejects.toMatchObject({
      driverError: { code: '23514' },
    });
  });

  it('TC-M10-38 undoing the one score is refused while a MODEL flag exists, and the evidence stays', async () => {
    await expect(migrate(db.url, 'undoLast')).rejects.toThrow(/one score|written|recorded/);
    expect(await q(`SELECT count(*)::int AS n FROM fraud_flags WHERE source = 'MODEL'`)).toEqual([
      { n: expect.any(Number) },
    ]);
    const [{ n }] = await q<{ n: number }>(
      `SELECT count(*)::int AS n FROM fraud_flags WHERE source = 'MODEL'`,
    );
    expect(n).toBeGreaterThan(0);
    expect(await q('SELECT version FROM risk_rule_sets WHERE version = 7')).toEqual([
      { version: 7 },
    ]);
  });
});
