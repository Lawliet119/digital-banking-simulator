import {
  FIND_DUE_TRANSFERS_SQL,
  FIND_RETRY_TRANSFERS_SQL,
  INSERT_DELAYED_FLAG_SQL,
} from '@modules/risk/graph/delayed-graph-scoring.service';
import { randomUUID } from 'node:crypto';
import { insertRuleOnlyDecision } from '../support/risk-decisions';
import { TransferFixture } from '../support/transfer-facts-fixture';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';

/**
 * ML M9, the three-mark model on real PostgreSQL: `fraud_flags.source = 'DELAYED_ML_V3'`, the evidence it
 * needs, and `delayed_risk_scores.mark_hours`. Its own database, because the down path of rule set 6 is
 * refused while a V3 flag exists, and `delayed-ml-flag.db-spec` undoes the migrations.
 */
const MODEL = 'lgbm-v3-20261204';
const TOP = JSON.stringify([
  { feature: 'as_of_hours', label: 'Số giờ kể từ giao dịch tại lúc chấm', contribution: 1.4 },
]);

describe('ML M9 three-mark flags: DELAYED_ML_V3 and mark_hours', () => {
  let db: TempDatabase;
  let fixture: TransferFixture;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;

  async function transfer(atMs?: number): Promise<string> {
    const [a, b] = await fixture.accounts(2);
    const at = new Date(atMs ?? Date.now()).toISOString();
    return (await fixture.transfer({ from: a, to: b, at })).id;
  }
  const openFlag = (id: string, probability = 0.9, source: string | null = null) =>
    q(INSERT_DELAYED_FLAG_SQL, [id, MODEL, probability, 0.0146, TOP, source]);

  beforeAll(async () => {
    db = await createTempDatabase();
    // Through rule set 6 only: TC-M9-92 undoes the LAST migration, which must stay this one when newer ones
    // are added (BL-457 added 1795000036000).
    await migrateThrough(db.url, 'AddRuleSetMarkModel1795000035000');
    fixture = new TransferFixture(db.runner);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('TC-M9-89 a fresh database has rule set 6: one model, t = 0 advisory, 24 h and 168 h flagging', async () => {
    const [row] = await q<{
      version: number;
      model: Record<string, unknown>;
      ml: unknown;
      delayed: unknown;
    }>(
      `SELECT version, config -> 'model' AS model, config -> 'ml' AS ml, config -> 'delayedMl' AS delayed
         FROM risk_rule_sets ORDER BY version DESC LIMIT 1`,
    );
    expect(row.version).toBe(6);
    expect(row.ml).toBeNull();
    expect(row.delayed).toBeNull();
    expect(row.model).toEqual({
      enabled: true,
      modelId: MODEL,
      marks: [
        { hours: 0, threshold: 0.0016464291365832246, role: 'ADVISORY' },
        { hours: 24, threshold: 0.014607583145735136, role: 'FLAG' },
        { hours: 168, threshold: 0.014607583145735136, role: 'FLAG' },
      ],
    });
  });

  it('TC-M9-90 a flag of the three-mark model has source DELAYED_ML_V3, the same evidence and a MEDIUM level', async () => {
    const id = await transfer();
    await insertRuleOnlyDecision(db.runner, id, { version: 6, ruleScore: 30 });
    expect(await openFlag(id, 0.4, 'DELAYED_ML_V3')).toEqual([{ transfer_id: id }]);
    const [flag] = await q(
      `SELECT score, risk_level, rule_set_version, source, ml_model_id, ml_probability
         FROM fraud_flags WHERE transfer_id = $1`,
      [id],
    );
    expect(flag).toMatchObject({
      score: 30,
      risk_level: 'MEDIUM',
      rule_set_version: 6,
      source: 'DELAYED_ML_V3',
      ml_model_id: MODEL,
      ml_probability: 0.4,
    });
    // The two invariants of BL-223 judge RULES flags only: no hits are needed for a model flag.
    expect(await q('SELECT 1 FROM fraud_rule_hits WHERE transfer_id = $1', [id])).toEqual([]);
  });

  it('TC-M9-91 a V3 flag still needs its evidence, and delayed_risk_scores.mark_hours takes 24 and 168 only', async () => {
    const id = await transfer();
    await insertRuleOnlyDecision(db.runner, id, { version: 6, ruleScore: 0 });
    await expect(
      q(
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,source) VALUES($1,0,'MEDIUM',6,'DELAYED_ML_V3')`,
        [id],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
    const insertMark = (mark: number, asOf: number) =>
      q(
        `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features, flag_outcome, mark_hours)
         VALUES ($1::uuid, $2::bigint, $3, 0.5, 0.1, true, '[]'::jsonb, 'NONE', $4::smallint)`,
        [id, String(asOf), MODEL, mark],
      );
    await insertMark(24, 1_700_000_000_000);
    await insertMark(168, 1_700_000_600_000);
    await expect(insertMark(48, 1_700_000_700_000)).rejects.toMatchObject({
      driverError: { code: '23514' },
    });
    // A row written without the column (every row before ML M9) is the 24-hour mark.
    const other = await transfer();
    await q(
      `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features)
       VALUES ($1::uuid, 1700000000000, $2, 0.5, 0.1, true, '[]'::jsonb)`,
      [other, MODEL],
    );
    expect(
      await q('SELECT mark_hours FROM delayed_risk_scores WHERE transfer_id = $1', [other]),
    ).toEqual([{ mark_hours: 24 }]);
  });

  it('TC-M9-93 the 168-hour pass scores only what was decided under the three-mark rule set, never the history of 4 and 5', async () => {
    const WEEK = 604_800_000;
    const AT = 1_900_000_000_000;
    const decide = async (version: number) => {
      const id = await transfer(AT);
      await q(
        `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
         VALUES ($1, $2, $3, 0, '{"ml": {"amount_log": 1}}'::jsonb)`,
        [id, randomUUID(), version],
      );
      return id;
    };
    const old = await decide(5);
    const current = await decide(6);
    const due = (gate: boolean) =>
      q<{ transfer_id: string }>(FIND_DUE_TRANSFERS_SQL, [
        String(WEEK),
        String(AT + 2 * WEEK),
        1000,
        gate,
        [],
        false,
      ]).then(rows => rows.map(r => r.transfer_id));
    // Without the gate (a rule set that scores the 24-hour mark only) both are due; with it only version 6 is.
    const open = await due(false);
    const gated = await due(true);
    expect(open).toEqual(expect.arrayContaining([old, current]));
    expect(gated).not.toContain(old);
    expect(gated).toContain(current);
  });

  it('TC-M9-94 a stored 168-hour feature row of a version 5 transfer is not retried, a version 6 one is', async () => {
    const DAY = 86_400_000;
    const AT = 1_910_000_000_000;
    const withFeatures = async (version: number, mark: number) => {
      const id = await transfer(AT);
      await q(
        `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
         VALUES ($1, $2, $3, 0, '{"ml": {"amount_log": 1}}'::jsonb)`,
        [id, randomUUID(), version],
      );
      await q(`INSERT INTO graph_features VALUES ($1, $2::bigint, true, 3, 0, 60, 1, 2, now())`, [
        id,
        String(AT + mark),
      ]);
      return id;
    };
    const old168 = await withFeatures(5, 7 * DAY);
    const new168 = await withFeatures(6, 7 * DAY);
    const found = (
      await q<{ transfer_id: string }>(FIND_RETRY_TRANSFERS_SQL, [
        String(AT),
        [],
        1000,
        String(DAY),
        false,
      ])
    ).map(r => r.transfer_id);
    expect(found).not.toContain(old168);
    expect(found).toContain(new168);
  });

  it('TC-M9-92 undoing rule set 6 is refused while a V3 flag exists, and the evidence stays', async () => {
    await expect(migrate(db.url, 'undoLast')).rejects.toThrow(/version 6|recorded|written/);
    expect(
      await q(`SELECT count(*)::int AS n FROM fraud_flags WHERE source = 'DELAYED_ML_V3'`),
    ).toEqual([{ n: 1 }]);
  });
});
