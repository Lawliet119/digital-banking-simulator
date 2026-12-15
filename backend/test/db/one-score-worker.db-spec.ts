import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { MlModelRegistry } from '@modules/risk/ml/ml-model-registry';
import { RiskScoringConsumer } from '@modules/risk/risk-scoring.consumer';
import { ML_RULE_FEATURE_NAMES, ML_V5_EXTRA_FEATURE_NAMES } from '@modules/risk/ml/ml-features';
import { toScore } from '@modules/risk/ml/model-score';
import { installSilentRootLogger } from '../support/silent-root-logger';
import { checkLedgerInvariants } from '../support/invariants';
import { startDepositApp } from '../support/deposit-app';
import { buildRiskConsumer, eventFor, riskFixtures } from '../support/risk-consumer';
import { createTempDatabase, migrate, type TempDatabase } from '../support/temp-database';

installSilentRootLogger();

/**
 * ML M10: the worker scores a transfer at t = 0 with the ONE score, on real PostgreSQL. A fresh database has rule set 7
 * (`model_only`): the six rules do not run, the model is the only scorer, the decision's `rule_score` is the 0-100 score,
 * a flag opens at 50 with source MODEL, and a model that cannot score STOPS the decision (nothing is written, the
 * message is retried) instead of recording a transfer as scored without a score.
 */
const MODEL_ID = 'lgbm-v5-20261205-s20261206';
const OPEN = 0.0031014794324192227;
const HIGH = 0.9999798270803327;
const RULE_COLUMNS = [...ML_RULE_FEATURE_NAMES, ...ML_V5_EXTRA_FEATURE_NAMES];

describe('ML M10 one score at t = 0 (worker)', () => {
  let db: TempDatabase;
  let app: Awaited<ReturnType<typeof startDepositApp>>;
  let fx: ReturnType<typeof riskFixtures>;
  let source: DataSource;
  let registry: MlModelRegistry;
  let emptyDir: string;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;
  const count = async (sql: string, args: unknown[]) =>
    (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, args))[0].n;

  /** A new account with 21M sends 20M to another owner: the very pattern the old rules R3 and R6 caught. */
  async function drain() {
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
    await migrate(db.url);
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

  it('TC-M10-40 a fresh database scores with version 7, whose model is the only scorer', async () => {
    const [row] = await q<{ version: number }>(
      'SELECT version FROM risk_rule_sets ORDER BY version DESC LIMIT 1',
    );
    expect(row.version).toBe(7);
  });

  it('TC-M10-41 the decision holds the one score, the model result and the seven raw columns; no rule ran', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await drain();

    await parts.consumer.handle(event);

    const decision = await decisionOf(transferId);
    expect(decision).toMatchObject({ rule_set_version: 7, ml_model_id: MODEL_ID });
    const probability = decision.ml_probability as number;
    // The score is the map of the model's probability, exactly as measured in Python.
    expect(decision.rule_score).toBe(toScore(probability, { open: OPEN, high: HIGH }));
    expect(await count('fraud_rule_hits WHERE transfer_id = $1', [transferId])).toBe(0);
    const snapshot = decision.feature_snapshot as {
      rule: Record<string, number | null>;
      ml: unknown;
    };
    expect(Object.keys(snapshot.rule).sort()).toEqual([...RULE_COLUMNS].sort());
    // A new account sending 20M of 21M: the raw columns say so (they are what R3 and R6 used to compare).
    expect(snapshot.rule.amount_to_balance).toBeCloseTo(20 / 21, 6);
    expect(snapshot.rule.account_age_hours).toBeLessThan(24);
    expect(snapshot.rule.reciprocal_transfers_30d).toBe(0);
    expect(snapshot.rule.seconds_since_reverse).toBeNull(); // JSON has no NaN
    expect(snapshot.rule.tx_count_10m).toBe(1);
  });

  it('TC-M10-42 a score of 50 or more opens a MODEL flag at mark 0 with the same score, level and evidence', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await drain();
    await parts.consumer.handle(event);
    const decision = await decisionOf(transferId);
    const flags = await q(
      `SELECT score, risk_level, source, ml_model_id, ml_probability, ml_threshold, ml_mark_hours
         FROM fraud_flags WHERE transfer_id = $1`,
      [transferId],
    );
    // The drain of a new account, which R3 and R6 used to catch, is scored 78 (MEDIUM): the flag must exist.
    expect(decision.rule_score).toBeGreaterThanOrEqual(50);
    {
      expect(flags).toEqual([
        {
          score: decision.rule_score,
          risk_level: (decision.rule_score as number) >= 80 ? 'HIGH' : 'MEDIUM',
          source: 'MODEL',
          ml_model_id: MODEL_ID,
          ml_probability: decision.ml_probability,
          ml_threshold: OPEN,
          ml_mark_hours: 0,
        },
      ]);
      expect(await count('audit_log WHERE action = $1', ['fraud.flagged'])).toBeGreaterThan(0);
    }
  });

  it('TC-M10-43 an ordinary transfer is scored below 50 and opens no flag', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await ordinary();
    await parts.consumer.handle(event);
    const decision = await decisionOf(transferId);
    expect(decision.rule_score as number).toBeLessThan(50);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(0);
  });

  it('TC-M10-44 a model the build does not have STOPS the decision: nothing is written and the message is retried', async () => {
    const parts = buildRiskConsumer(source, { models: MlModelRegistry.load(emptyDir) });
    const { transferId, event } = await drain();
    await expect(parts.consumer.handle(event)).rejects.toThrow(/model_missing|One-score/);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(0);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBe(0);
    // The message is not marked as processed, so the retry scores it once the model is there.
    const retry = buildRiskConsumer(source, { models: registry });
    await retry.consumer.handle(event);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(1);
  });

  it('TC-M10-45 a worker built without a model registry STOPS the decision too, never records a transfer unscored', async () => {
    // The consumer is built by hand WITHOUT its last argument (the registry), as a module that forgot it would.
    const parts = buildRiskConsumer(source, {
      make: (...args) =>
        new RiskScoringConsumer(
          args[0],
          args[1],
          args[2],
          args[3],
          args[4],
          args[5],
          args[6],
          args[7],
        ),
    });
    const { transferId, event } = await ordinary();
    await expect(parts.consumer.handle(event)).rejects.toThrow();
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(0);
  });

  it('TC-M10-46 a fault reading the ML features STOPS the decision', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await ordinary();
    jest.spyOn(parts.provider, 'extractMl').mockRejectedValue(new Error('read failed'));
    await expect(parts.consumer.handle(event)).rejects.toThrow();
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(0);
  });

  it('TC-M10-47 a redelivered event decides once: one decision, at most one flag', async () => {
    const parts = buildRiskConsumer(source, { models: registry });
    const { transferId, event } = await drain();
    await parts.consumer.handle(event);
    await parts.consumer.handle(event);
    expect(await count('risk_decisions WHERE transfer_id = $1', [transferId])).toBe(1);
    expect(await count('fraud_flags WHERE transfer_id = $1', [transferId])).toBeLessThanOrEqual(1);
  });
});
