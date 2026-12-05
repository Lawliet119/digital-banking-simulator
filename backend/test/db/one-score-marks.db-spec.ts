import { randomUUID } from 'node:crypto';
import {
  FIND_DUE_TRANSFERS_SQL,
  FIND_RETRY_TRANSFERS_SQL,
  INSERT_DELAYED_SCORE_SQL,
  INSERT_MODEL_FLAG_SQL,
} from '@modules/risk/graph/delayed-graph-scoring.service';
import { TransferFixture } from '../support/transfer-facts-fixture';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

/**
 * ML M10, the one score at the LATER marks on real PostgreSQL: the MODEL flag of 24 h and 168 h keeps the score and the
 * level of its own mark (not the decision's), `delayed_risk_scores.score` stores it, and the due / retry queries leave
 * out a decision written before the one score (no raw `rule` columns), which can never be scored.
 */
const MODEL = 'lgbm-v5-20261205-s20261206';
const OPEN = 0.0031014794324192227;
const DAY = 86_400_000;
const WEEK = 7 * DAY;
const AT = 1_920_000_000_000;
const TOP = JSON.stringify([
  { feature: 'as_of_hours', label: 'Số giờ kể từ giao dịch tại lúc chấm', contribution: 1.4 },
]);
const RULE = {
  tx_count_10m: 1,
  new_recipients_1h: 1,
  amount_to_median_30d: null,
  account_age_hours: 3,
  amount_to_balance: 0.9,
  seconds_since_reverse: null,
  reciprocal_transfers_30d: 0,
};

describe('ML M10 one score at the marks 24 h and 168 h', () => {
  let db: TempDatabase;
  let fixture: TransferFixture;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;

  /** A transfer decided at t = 0 with the given version, snapshot and decision score. */
  async function decided(version: number, snapshot: object, score = 5): Promise<string> {
    const [a, b] = await fixture.accounts(2);
    const id = (await fixture.transfer({ from: a, to: b, at: new Date(AT).toISOString() })).id;
    await q(
      `INSERT INTO risk_decisions (transfer_id, event_id, rule_set_version, rule_score, feature_snapshot)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [id, randomUUID(), version, score, JSON.stringify(snapshot)],
    );
    return id;
  }
  const modelFlag = (id: string, score: number, mark: number) =>
    q(INSERT_MODEL_FLAG_SQL, [id, MODEL, 0.4, OPEN, TOP, score, mark]);
  const storeMark = (id: string, mark: 24 | 168, score: number, outcome: string) =>
    q(INSERT_DELAYED_SCORE_SQL, [
      id,
      String(AT + (mark === 24 ? DAY : WEEK)),
      MODEL,
      0.4,
      OPEN,
      true,
      '[]',
      outcome,
      mark,
      score,
    ]);

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    fixture = new TransferFixture(db.runner);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('TC-M10-60 the flag of mark 24 keeps ITS score and level, not the decision score of t = 0', async () => {
    const id = await decided(7, { ml: { amount_log: 1 }, rule: RULE }, 12);
    expect(await modelFlag(id, 64, 24)).toEqual([{ transfer_id: id }]);
    const [flag] = await q(
      `SELECT score, risk_level, rule_set_version, source, ml_mark_hours, ml_model_id
         FROM fraud_flags WHERE transfer_id = $1`,
      [id],
    );
    expect(flag).toEqual({
      score: 64,
      risk_level: 'MEDIUM',
      rule_set_version: 7,
      source: 'MODEL',
      ml_mark_hours: 24,
      ml_model_id: MODEL,
    });
    const [decision] = await q('SELECT rule_score FROM risk_decisions WHERE transfer_id = $1', [
      id,
    ]);
    expect(decision.rule_score).toBe(12); // the decision never changes
  });

  it('TC-M10-61 a score of 80 or more at mark 168 is HIGH, and a transfer that has a flag keeps it', async () => {
    const id = await decided(7, { ml: { amount_log: 1 }, rule: RULE });
    expect(await modelFlag(id, 91, 168)).toEqual([{ transfer_id: id }]);
    expect(
      await q('SELECT risk_level, ml_mark_hours FROM fraud_flags WHERE transfer_id = $1', [id]),
    ).toEqual([{ risk_level: 'HIGH', ml_mark_hours: 168 }]);
    expect(await modelFlag(id, 55, 24)).toEqual([]);
    expect(await q('SELECT score FROM fraud_flags WHERE transfer_id = $1', [id])).toEqual([
      { score: 91 },
    ]);
  });

  it('TC-M10-62 delayed_risk_scores.score stores the score of each mark, and stays empty for the old versions', async () => {
    const id = await decided(7, { ml: { amount_log: 1 }, rule: RULE });
    await storeMark(id, 24, 52, 'NONE');
    await storeMark(id, 168, 88, 'NONE');
    expect(
      await q(
        'SELECT mark_hours, score FROM delayed_risk_scores WHERE transfer_id = $1 ORDER BY mark_hours',
        [id],
      ),
    ).toEqual([
      { mark_hours: 24, score: 52 },
      { mark_hours: 168, score: 88 },
    ]);
    const old = await decided(6, { ml: { amount_log: 1 } });
    await q(INSERT_DELAYED_SCORE_SQL, [
      old,
      String(AT + DAY),
      'lgbm-v3-20261204',
      0.4,
      0.01,
      true,
      '[]',
      'NONE',
      24,
      null,
    ]);
    expect(await q('SELECT score FROM delayed_risk_scores WHERE transfer_id = $1', [old])).toEqual([
      { score: null },
    ]);
  });

  it('TC-M10-63 the due query under the one score takes only a decision with the raw columns, and hands them over', async () => {
    const withRule = await decided(7, { ml: { amount_log: 1 }, rule: RULE });
    const without = await decided(6, { ml: { amount_log: 1 } });
    const due = (oneScore: boolean) =>
      q<{ transfer_id: string; rule_features: unknown }>(FIND_DUE_TRANSFERS_SQL, [
        String(DAY),
        String(AT + 3 * WEEK),
        1000,
        true,
        [],
        oneScore,
      ]);
    const open = await due(false);
    expect(open.map(r => r.transfer_id)).toEqual(expect.arrayContaining([withRule, without]));
    const gated = await due(true);
    expect(gated.map(r => r.transfer_id)).toContain(withRule);
    expect(gated.map(r => r.transfer_id)).not.toContain(without);
    expect(gated.find(r => r.transfer_id === withRule)?.rule_features).toEqual(RULE);
  });

  it('TC-M10-64 the retry query under the one score leaves out a decision without the raw columns', async () => {
    const withRule = await decided(7, { ml: { amount_log: 1 }, rule: RULE });
    const without = await decided(6, { ml: { amount_log: 1 } });
    for (const id of [withRule, without]) {
      await q(`INSERT INTO graph_features VALUES ($1, $2::bigint, true, 3, 0, 60, 1, 2, now())`, [
        id,
        String(AT + WEEK),
      ]);
    }
    const found = async (oneScore: boolean) =>
      (
        await q<{ transfer_id: string; rule_features: unknown }>(FIND_RETRY_TRANSFERS_SQL, [
          String(AT),
          [],
          1000,
          String(DAY),
          oneScore,
        ])
      ).filter(r => r.transfer_id === withRule || r.transfer_id === without);
    expect((await found(false)).map(r => r.transfer_id)).toEqual(
      expect.arrayContaining([withRule, without]),
    );
    const gated = await found(true);
    expect(gated.map(r => r.transfer_id)).toEqual([withRule]);
    expect(gated[0].rule_features).toEqual(RULE);
  });
});
