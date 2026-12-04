import { randomUUID } from 'node:crypto';
import { INSERT_DELAYED_FLAG_SQL } from '@modules/risk/graph/delayed-graph-scoring.service';
import { insertFlaggedDecision, insertRuleOnlyDecision } from '../support/risk-decisions';
import { TransferFixture } from '../support/transfer-facts-fixture';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';

/**
 * ML M7, post-hoc flagging, on real PostgreSQL: the model flag of t + 24h (`source = 'DELAYED_ML_V2'`)
 * next to the flag of the rules, the invariants that still hold for it, and the migrations' down paths.
 */
const MODEL = 'lgbm-v2-20261203';
const TOP = JSON.stringify([
  { feature: 'cycle_length', label: 'Độ dài chu trình', contribution: 1.4 },
]);

describe('ML M7 delayed ML flags: fraud_flags.source, delayed_risk_scores.flag_outcome, rule set 5', () => {
  let db: TempDatabase;
  let fixture: TransferFixture;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;

  async function transfer(): Promise<string> {
    const [a, b] = await fixture.accounts(2);
    return (await fixture.transfer({ from: a, to: b, at: new Date().toISOString() })).id;
  }
  const openFlag = (id: string, probability = 0.9) =>
    q(INSERT_DELAYED_FLAG_SQL, [id, MODEL, probability, 0.105, TOP]);

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    fixture = new TransferFixture(db.runner);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('TC-M7-90 a fresh database has rule set 5 with the delayed model live', async () => {
    const [row] = await q<{ version: number; delayed: Record<string, unknown> }>(
      `SELECT version, config -> 'delayedMl' AS delayed FROM risk_rule_sets ORDER BY version DESC LIMIT 1`,
    );
    expect(row.version).toBe(5);
    expect(row.delayed).toEqual({
      enabled: true,
      shadow: false,
      modelId: MODEL,
      threshold: 0.10508542398757115,
    });
  });

  it('TC-M7-91 a transfer the rules did not flag gets a DELAYED_ML_V2 flag with the evidence, from its decision', async () => {
    const id = await transfer();
    await insertRuleOnlyDecision(db.runner, id, { version: 5, ruleScore: 30 });
    const opened = await openFlag(id);
    expect(opened).toEqual([{ transfer_id: id }]);
    const [flag] = await q(
      `SELECT score, risk_level, rule_set_version, source, ml_model_id, ml_probability,
              ml_threshold, ml_top_features, review_status
         FROM fraud_flags WHERE transfer_id = $1`,
      [id],
    );
    expect(flag).toMatchObject({
      score: 30,
      risk_level: 'MEDIUM',
      rule_set_version: 5,
      source: 'DELAYED_ML_V2',
      ml_model_id: MODEL,
      ml_probability: 0.9,
      ml_threshold: 0.105,
      review_status: 'OPEN',
    });
    expect(flag.ml_top_features).toHaveLength(1);
    expect(await q('SELECT 1 FROM fraud_rule_hits WHERE transfer_id = $1', [id])).toEqual([]);
  });

  it('TC-M7-92 a transfer the rules already flagged keeps its flag: no second flag, source stays RULES', async () => {
    const id = await transfer();
    await insertFlaggedDecision(db.runner, id, { score: 45, level: 'MEDIUM', version: 5 });
    expect(await openFlag(id)).toEqual([]);
    expect(
      await q('SELECT source, ml_model_id, score FROM fraud_flags WHERE transfer_id = $1', [id]),
    ).toEqual([{ source: 'RULES', ml_model_id: null, score: 45 }]);
  });

  it('TC-M7-93 a transfer with no decision gets no flag', async () => {
    expect(await openFlag(await transfer())).toEqual([]);
  });

  it('TC-M7-94 the flag columns refuse a half evidence, a HIGH model flag and a RULES flag with evidence', async () => {
    const cases: [string, string, unknown[]][] = [
      [
        'model flag without evidence',
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,source) VALUES($1,0,'MEDIUM',5,'DELAYED_ML_V2')`,
        [],
      ],
      [
        'model flag with HIGH level',
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,source,ml_model_id,ml_probability,ml_threshold,ml_top_features)
         VALUES($1,0,'HIGH',5,'DELAYED_ML_V2','${MODEL}',0.9,0.1,'${TOP}'::jsonb)`,
        [],
      ],
      [
        'RULES flag with a model id',
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,ml_model_id) VALUES($1,0,'MEDIUM',5,'${MODEL}')`,
        [],
      ],
      [
        'unknown source',
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version,source) VALUES($1,0,'MEDIUM',5,'OTHER')`,
        [],
      ],
    ];
    for (const [name, sql, extra] of cases) {
      const id = await transfer();
      await insertRuleOnlyDecision(db.runner, id, { version: 5, ruleScore: 0 });
      await expect(q(sql, [id, ...extra])).rejects.toMatchObject({
        driverError: { code: '23514' },
      });
      expect(await q('SELECT 1 FROM fraud_flags WHERE transfer_id = $1', [id])).toEqual([]);
      void name;
    }
  });

  it('TC-M7-95 a RULES flag is still judged by its hits and its level', async () => {
    const id = await transfer();
    await insertRuleOnlyDecision(db.runner, id, { version: 5, ruleScore: 45 });
    // Score 45 equals the decision, but no hit adds up to it: refused at commit.
    await expect(
      q(
        `INSERT INTO fraud_flags(transfer_id,score,risk_level,rule_set_version) VALUES($1,45,'MEDIUM',5)`,
        [id],
      ),
    ).rejects.toMatchObject({ driverError: { code: '23514' } });
  });

  it('TC-M7-96 delayed_risk_scores takes the four outcomes and refuses another', async () => {
    for (const outcome of ['SHADOW', 'NONE', 'OPENED', 'CONFIRMED']) {
      const id = await transfer();
      await q(
        `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features, flag_outcome)
         VALUES ($1::uuid, 1700000000000, $2, 0.5, 0.1, true, '[]'::jsonb, $3)`,
        [id, MODEL, outcome],
      );
    }
    await expect(
      q(
        `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features, flag_outcome)
         VALUES ($1::uuid, 1700000000000, $2, 0.5, 0.1, true, '[]'::jsonb, 'MAYBE')`,
        [randomUUID(), MODEL],
      ),
    ).rejects.toThrow();
  });

  it('TC-M7-97 undoing the two migrations: refused while a model flag exists, clean on an empty database', async () => {
    const clean = await createTempDatabase();
    try {
      await migrateThrough(clean.url, 'AddRuleSetDelayedMlLive1795000032000');
      await migrate(clean.url, 'undoLast');
      expect(await clean.runner.query('SELECT max(version)::int AS v FROM risk_rule_sets')).toEqual(
        [{ v: 4 }],
      );
      await migrate(clean.url, 'undoLast');
      expect(
        await clean.runner.query(
          `SELECT count(*)::int AS n FROM information_schema.columns
            WHERE table_name = 'fraud_flags' AND column_name = 'source'`,
        ),
      ).toEqual([{ n: 0 }]);
      await migrateThrough(clean.url, 'AddRuleSetDelayedMlLive1795000032000');
    } finally {
      await clean.drop();
    }
    // This database holds a model flag (TC-M7-91): the revert must not erase it.
    await expect(migrate(db.url, 'undoLast')).rejects.toThrow(/version 5|recorded/);
  });
});
