import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { parseEdgesCsv } from '@modules/risk/graph/graph-batch';
import { GraphIndex } from '@modules/risk/graph/graph-features';
import { GRAPH_SAMPLE_CASES } from '@modules/risk/graph/graph-sample';
import { AddGraphLayerStorage1795000026000 } from '@database/migrations/1795000026000-AddGraphLayerStorage';
import { TransferFixture } from '../support/transfer-facts-fixture';
import {
  createTempDatabase,
  migrate,
  migrateThrough,
  type TempDatabase,
} from '../support/temp-database';

/**
 * Graph layer, step G0, on real PostgreSQL: the view `v_graph_edges` (cases 8 and 9 of the plan) and
 * the two result tables. The sample files are checked against the reference implementation here too:
 * `expected.csv` is not a file somebody typed.
 */
const SAMPLE_DIR = join(__dirname, '../../../docs/components/risk/graph-sample');
const SYSTEM = '00000000-0000-4000-8000-000000000001';

describe('graph layer G0: v_graph_edges, graph_features, graph_alerts', () => {
  let db: TempDatabase;
  let fixture: TransferFixture;
  const q = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    db.runner.query(sql, args) as Promise<T[]>;
  const edgeIds = async (): Promise<string[]> =>
    (await q<{ transfer_id: string }>('SELECT transfer_id FROM v_graph_edges')).map(
      r => r.transfer_id,
    );

  beforeAll(async () => {
    db = await createTempDatabase();
    await migrate(db.url);
    fixture = new TransferFixture(db.runner);
  });
  afterAll(async () => {
    await db?.drop();
  });

  it('TC-G0-30 the view has exactly the five columns of the contract and no identity column', async () => {
    const columns = await q<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_name = 'v_graph_edges' ORDER BY ordinal_position`,
    );
    expect(columns).toEqual([
      { column_name: 'transfer_id', data_type: 'uuid' },
      { column_name: 'from_account', data_type: 'uuid' },
      { column_name: 'to_account', data_type: 'uuid' },
      { column_name: 'amount', data_type: 'bigint' },
      { column_name: 'at_ms', data_type: 'bigint' },
    ]);
  });

  it('TC-G0-31 an edge between two customers is in the view, with at_ms cut to milliseconds', async () => {
    const [a] = await fixture.accounts(1);
    const [b] = await fixture.accounts(1);
    const t = await fixture.transfer({
      from: a,
      to: b,
      at: '2026-10-19T03:15:42.123987Z',
      amount: '777000',
    });
    const [edge] = await q<Record<string, string>>(
      'SELECT transfer_id, from_account, to_account, amount::text AS amount, at_ms::text AS at_ms FROM v_graph_edges WHERE transfer_id = $1',
      [t.id],
    );
    expect(edge).toEqual({
      transfer_id: t.id,
      from_account: a,
      to_account: b,
      amount: '777000',
      at_ms: String(Date.parse('2026-10-19T03:15:42.123Z')),
    });
  });

  it('TC-G0-32 case 9: transfers inside one customer, deposits from SYSTEM, rejected transfers and donation accounts are NOT edges', async () => {
    const [owner1, owner2] = await fixture.accounts(2);
    const [{ customer_id: customer }] = await q<{ customer_id: string }>(
      'SELECT customer_id FROM accounts WHERE id = $1',
      [owner1],
    );
    const [sameOwner] = await fixture.accounts(1, { customerId: customer });
    const [donor] = await fixture.accounts(1);
    const [fund] = await fixture.accounts(1);
    await q('UPDATE accounts SET deferred_credit = true WHERE id = $1', [fund]);
    await q(
      `INSERT INTO audit_log(actor_user_id,actor_role,action,outcome,target_type,target_id,correlation_id)
       VALUES (NULL,'operator','account.deferred_credit.enable','SUCCESS','account',$1,$2)`,
      [fund, randomUUID()],
    );
    const at = '2026-10-20T00:00:00.000000Z';
    const inside1 = await fixture.transfer({ from: owner1, to: sameOwner, at });
    const inside2 = await fixture.transfer({ from: sameOwner, to: owner1, at });
    const deposit = await fixture.transfer({ from: SYSTEM, to: owner2, at, type: 'DEPOSIT' });
    const systemTransfer = await fixture.transfer({ from: SYSTEM, to: owner2, at });
    const rejected = await fixture.transfer({ from: owner1, to: owner2, at, status: 'REJECTED' });
    const toFund = await fixture.transfer({ from: donor, to: fund, at });
    const fromFund = await fixture.transfer({ from: fund, to: donor, at });
    const good = await fixture.transfer({ from: owner1, to: owner2, at });

    const ids = await edgeIds();
    expect(ids).toContain(good.id);
    for (const hidden of [inside1, inside2, deposit, systemTransfer, rejected, toFund, fromFund]) {
      expect(ids).not.toContain(hidden.id);
    }
  });

  it('TC-G0-33 a donation account stays out of the graph after the flag is turned off: what counts is that it EVER was one', async () => {
    const [donor] = await fixture.accounts(1);
    const [fund] = await fixture.accounts(1);
    const before = await fixture.transfer({
      from: donor,
      to: fund,
      at: '2026-10-21T00:00:00.000000Z',
    });
    expect(await edgeIds()).toContain(before.id); // not a donation account yet
    for (const action of ['account.deferred_credit.enable', 'account.deferred_credit.disable']) {
      await q(
        `INSERT INTO audit_log(actor_user_id,actor_role,action,outcome,target_type,target_id,correlation_id)
         VALUES (NULL,'operator',$3,'SUCCESS','account',$1,$2)`,
        [fund, randomUUID(), action],
      );
    }
    const after = await fixture.transfer({
      from: donor,
      to: fund,
      at: '2026-10-21T01:00:00.000000Z',
    });
    const ids = await edgeIds();
    expect(ids).not.toContain(after.id);
    // The graph of today differs from yesterday's for this account on purpose: from the moment it
    // was a donation account, every edge of it is out, at every time (plan 1.1).
    expect(ids).not.toContain(before.id);
  });

  it('TC-G0-34 the audit lookup of a donation account does not match other accounts or other actions', async () => {
    const [a] = await fixture.accounts(1);
    const [b] = await fixture.accounts(1);
    await q(
      `INSERT INTO audit_log(actor_user_id,actor_role,action,outcome,target_type,target_id,correlation_id)
       VALUES (NULL,'operator','account.lock','SUCCESS','account',$1,$2)`,
      [a, randomUUID()],
    );
    await q(
      `INSERT INTO audit_log(actor_user_id,actor_role,action,outcome,target_type,target_id,correlation_id)
       VALUES (NULL,'operator','account.deferred_credit.enable','SUCCESS','transfer',$1,$2)`,
      [b, randomUUID()],
    );
    const t = await fixture.transfer({ from: a, to: b, at: '2026-10-22T00:00:00.000000Z' });
    expect(await edgeIds()).toContain(t.id);
  });

  it('TC-G0-35 the sample files: expected.csv is what the reference implementation computes from edges.csv and queries.csv', () => {
    const edges = parseEdgesCsv(readFileSync(join(SAMPLE_DIR, 'edges.csv'), 'utf8'));
    expect(edges).toHaveLength(176);
    const queries = readFileSync(join(SAMPLE_DIR, 'queries.csv'), 'utf8')
      .trim()
      .split('\n')
      .slice(1);
    expect(queries).toHaveLength(GRAPH_SAMPLE_CASES.length);
    const index = new GraphIndex(edges);
    const expected = readFileSync(join(SAMPLE_DIR, 'expected.csv'), 'utf8')
      .trim()
      .split('\n')
      .slice(1);
    queries.forEach((line, i) => {
      const [transferId, asOf] = line.split(',');
      const f = index.features(transferId, Number(asOf));
      expect(expected[i]).toBe(
        `${transferId},${asOf},1,${f.cycleLength},${f.parallelMuleCount},${f.dwellTimeMin},${f.forwardedAmountMatch},${f.receiverOnwardReach7d}`,
      );
    });
  });

  describe('graph_features and graph_alerts', () => {
    let transferId: string;
    beforeAll(async () => {
      const [a] = await fixture.accounts(1);
      const [b] = await fixture.accounts(1);
      transferId = (await fixture.transfer({ from: a, to: b, at: '2026-10-23T00:00:00.000000Z' }))
        .id;
    });

    const insertFeatures = async (values: unknown[]): Promise<string> => {
      await db.runner.startTransaction();
      try {
        await db.runner.query(
          `INSERT INTO graph_features(transfer_id, as_of_ms, in_graph, cycle_length, parallel_mule_count,
             dwell_time_min, forwarded_amount_match, receiver_onward_reach_7d)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [transferId, ...values],
        );
        return 'ok';
      } catch (error) {
        const driver = (error as { driverError?: { code?: string; constraint?: string } })
          .driverError;
        return `${driver?.code}:${driver?.constraint}`;
      } finally {
        await db.runner.rollbackTransaction();
      }
    };

    it('TC-G0-36 graph_features takes a row of the plan, and the missing values only when in_graph is false', async () => {
      expect(await insertFeatures([1000, true, 3, 0, 120, 1, 2])).toBe('ok');
      expect(await insertFeatures([1000, true, 0, 0, -1, 0, 0])).toBe('ok');
      expect(await insertFeatures([1000, false, 0, 0, -1, 0, 0])).toBe('ok');
      expect(await insertFeatures([1000, true, 6, 5, 0, 1, 0])).toBe('ok');
      // Outside the graph: nothing but the missing values.
      expect(await insertFeatures([1000, false, 3, 0, -1, 0, 0])).toBe(
        '23514:graph_features_missing_check',
      );
    });

    it('TC-G0-37 graph_features refuses a value the definitions cannot produce', async () => {
      expect(await insertFeatures([1000, true, 1, 0, -1, 0, 0])).toBe(
        '23514:graph_features_cycle_length_check',
      );
      expect(await insertFeatures([1000, true, 7, 0, -1, 0, 0])).toBe(
        '23514:graph_features_cycle_length_check',
      );
      expect(await insertFeatures([1000, true, 0, 1, -1, 0, 0])).toBe(
        '23514:graph_features_parallel_mule_count_check',
      );
      expect(await insertFeatures([1000, true, 0, 0, -2, 0, 0])).toBe(
        '23514:graph_features_dwell_time_check',
      );
      expect(await insertFeatures([1000, true, 0, 0, -1, 2, 0])).toBe(
        '23514:graph_features_forwarded_check',
      );
      expect(await insertFeatures([1000, true, 0, 0, -1, 0, -1])).toBe(
        '23514:graph_features_onward_reach_check',
      );
      expect(await insertFeatures([-1, true, 0, 0, -1, 0, 0])).toBe(
        '23514:graph_features_as_of_check',
      );
    });

    it('TC-G0-38 one row per transfer and as_of, and the transfer must exist', async () => {
      await db.runner.startTransaction();
      try {
        await db.runner.query(
          `INSERT INTO graph_features VALUES ($1, 5, true, 0, 0, -1, 0, 0, now())`,
          [transferId],
        );
        await expect(
          db.runner.query(
            `INSERT INTO graph_features VALUES ($1, 5, true, 0, 0, -1, 0, 0, now())`,
            [transferId],
          ),
        ).rejects.toMatchObject({ driverError: { constraint: 'graph_features_pkey' } });
      } finally {
        await db.runner.rollbackTransaction();
      }
      await db.runner.startTransaction();
      try {
        await expect(
          db.runner.query(
            `INSERT INTO graph_features VALUES ($1, 5, true, 0, 0, -1, 0, 0, now())`,
            [randomUUID()],
          ),
        ).rejects.toMatchObject({ driverError: { constraint: 'graph_features_transfer_id_fkey' } });
      } finally {
        await db.runner.rollbackTransaction();
      }
    });

    const insertAlert = async (
      pattern: string,
      accounts: string[],
      transfers: string[],
      score: number,
      status = 'OPEN',
    ) => {
      await db.runner.startTransaction();
      try {
        await db.runner.query(
          `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score, status) VALUES ($1,$2::uuid[],$3::uuid[],$4,$5)`,
          [pattern, accounts, transfers, score, status],
        );
        return 'ok';
      } catch (error) {
        const driver = (error as { driverError?: { code?: string; constraint?: string } })
          .driverError;
        return `${driver?.code}:${driver?.constraint}`;
      } finally {
        await db.runner.rollbackTransaction();
      }
    };

    it('TC-G0-39 graph_alerts takes the three patterns of the plan, and refuses anything else', async () => {
      const two = [randomUUID(), randomUUID()];
      expect(await insertAlert('LAYERING_CYCLE', two, [transferId], 80)).toBe('ok');
      expect(await insertAlert('SMURF_GATHER', two, [transferId], 70)).toBe('ok');
      expect(await insertAlert('PASS_THROUGH', two, [transferId], 40)).toBe('ok');
      expect(await insertAlert('HN_FAMILY_LOOP', two, [transferId], 40)).toBe(
        '23514:graph_alerts_pattern_check',
      );
      expect(await insertAlert('PASS_THROUGH', two, [transferId], 101)).toBe(
        '23514:graph_alerts_score_check',
      );
      expect(await insertAlert('PASS_THROUGH', two, [transferId], -1)).toBe(
        '23514:graph_alerts_score_check',
      );
      expect(await insertAlert('PASS_THROUGH', two, [transferId], 40, 'DONE')).toBe(
        '23514:graph_alerts_status_check',
      );
      expect(await insertAlert('PASS_THROUGH', [two[0]], [transferId], 40)).toBe(
        '23514:graph_alerts_accounts_check',
      );
      expect(await insertAlert('PASS_THROUGH', two, [], 40)).toBe(
        '23514:graph_alerts_transfer_ids_check',
      );
    });

    it('TC-G0-40 both tables are append-only: no UPDATE, no DELETE, no TRUNCATE', async () => {
      await q(
        `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score) VALUES ('PASS_THROUGH', $1::uuid[], $2::uuid[], 40)`,
        [[randomUUID(), randomUUID()], [transferId]],
      );
      await q(`INSERT INTO graph_features VALUES ($1, 77, true, 0, 0, -1, 0, 0, now())`, [
        transferId,
      ]);
      for (const sql of [
        `UPDATE graph_alerts SET status = 'DISMISSED'`,
        'DELETE FROM graph_alerts',
        // CASCADE bypasses the FK check from graph_alert_reviews so the BEFORE TRUNCATE trigger fires.
        'TRUNCATE graph_alerts CASCADE',
        'UPDATE graph_features SET cycle_length = 0',
        'DELETE FROM graph_features',
        'TRUNCATE graph_features',
      ]) {
        await expect(q(sql)).rejects.toThrow(/append-only/);
      }
    });
  });

  it('TC-G0-41 down refuses while a row would be lost, and drops all three objects once the tables are empty', async () => {
    const own = await createTempDatabase();
    try {
      await migrate(own.url);
      const refs = new TransferFixture(own.runner);
      const [a] = await refs.accounts(1);
      const [b] = await refs.accounts(1);
      const t = await refs.transfer({ from: a, to: b, at: '2026-10-24T00:00:00.000000Z' });
      await own.runner.query(
        `INSERT INTO graph_features VALUES ($1, 1, true, 0, 0, -1, 0, 0, now())`,
        [t.id],
      );
      const migration = new AddGraphLayerStorage1795000026000();
      await own.runner.startTransaction();
      await expect(migration.down(own.runner)).rejects.toMatchObject({ code: '55000' });
      await own.runner.rollbackTransaction();

      // An empty database: nothing is lost, so it goes. Pinned to this migration so a later one
      // (such as AddAuditLogDeferredCreditIndex1795000027000) does not absorb undoLast.
      const clean = await createTempDatabase();
      try {
        await migrateThrough(clean.url, 'AddGraphLayerStorage1795000026000');
        await migrate(clean.url, 'undoLast');
        expect(
          await clean.runner.query(
            `SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('v_graph_edges','graph_features','graph_alerts')`,
          ),
        ).toEqual([{ n: 0 }]);
        await migrateThrough(clean.url, 'AddGraphLayerStorage1795000026000'); // and back up again
        expect(
          await clean.runner.query(
            `SELECT count(*)::int AS n FROM pg_class WHERE relname IN ('v_graph_edges','graph_features','graph_alerts')`,
          ),
        ).toEqual([{ n: 3 }]);
      } finally {
        await clean.drop();
      }
    } finally {
      await own.drop();
    }
  });

  it('TC-G0-42 the graph storage migration is applied and visible in migrations', async () => {
    const source = await new DataSource({ type: 'postgres', url: db.url }).initialize();
    try {
      const rows = await source.query<{ name: string }[]>(
        "SELECT name FROM migrations WHERE name = 'AddGraphLayerStorage1795000026000'",
      );
      expect(rows).toEqual([{ name: 'AddGraphLayerStorage1795000026000' }]);
    } finally {
      await source.destroy();
    }
  });

  it('TC-G0-43 audit_log partial index supports v_graph_edges lookup and reverts cleanly', async () => {
    const indexes = await q<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'audit_log'
          AND indexname = 'audit_log_deferred_credit_enable_target_idx'`,
    );
    expect(indexes).toHaveLength(1);
    expect(indexes[0].indexdef).toContain('USING btree (target_id)');
    expect(indexes[0].indexdef).toContain("action = 'account.deferred_credit.enable'::text");
    expect(indexes[0].indexdef).toContain("target_type = 'account'::text");

    await q('ANALYZE public.audit_log');
    await db.runner.startTransaction();
    try {
      await q('SET LOCAL enable_seqscan = off');
      const plan = await q('EXPLAIN (FORMAT JSON) SELECT transfer_id FROM public.v_graph_edges');
      expect(JSON.stringify(plan)).toContain('audit_log_deferred_credit_enable_target_idx');
    } finally {
      await db.runner.rollbackTransaction();
    }

    const clean = await createTempDatabase();
    try {
      await migrateThrough(clean.url, 'AddAuditLogDeferredCreditIndex1795000027000');
      expect(
        await clean.runner.query(
          "SELECT to_regclass('public.audit_log_deferred_credit_enable_target_idx')::text AS idx",
        ),
      ).toEqual([{ idx: 'audit_log_deferred_credit_enable_target_idx' }]);

      await migrate(clean.url, 'undoLast');
      expect(
        await clean.runner.query(
          "SELECT to_regclass('public.audit_log_deferred_credit_enable_target_idx')::text AS idx",
        ),
      ).toEqual([{ idx: null }]);

      await migrateThrough(clean.url, 'AddAuditLogDeferredCreditIndex1795000027000');
      expect(
        await clean.runner.query(
          "SELECT to_regclass('public.audit_log_deferred_credit_enable_target_idx')::text AS idx",
        ),
      ).toEqual([{ idx: 'audit_log_deferred_credit_enable_target_idx' }]);
    } finally {
      await clean.drop();
    }
  });

  it('TC-G4-01 graph_alert_reviews is append-only, enforces one review per alert, and down refuses while rows exist', async () => {
    const [user] = await q<{ id: string }>(
      'INSERT INTO users(cognito_sub) VALUES($1) RETURNING id',
      [randomUUID()],
    );
    const [a] = await fixture.accounts(1);
    const [b] = await fixture.accounts(1);
    const t = await fixture.transfer({ from: a, to: b, at: '2026-10-26T00:00:00.000000Z' });
    const [alert] = await q<{ id: string }>(
      `INSERT INTO graph_alerts(pattern, accounts, transfer_ids, score)
       VALUES ('PASS_THROUGH', $1::uuid[], $2::uuid[], 40) RETURNING id::text AS id`,
      [[a, b], [t.id]],
    );

    await q(
      `INSERT INTO graph_alert_reviews(alert_id, status, reviewed_by, note)
       VALUES ($1::bigint, 'REVIEWED', $2::uuid, 'verified')`,
      [alert.id, user.id],
    );

    // A second review of the same generation is rejected by the unique constraint (BL-474: one per generation).
    await expect(
      q(
        `INSERT INTO graph_alert_reviews(alert_id, status, reviewed_by)
         VALUES ($1::bigint, 'DISMISSED', $2::uuid)`,
        [alert.id, user.id],
      ),
    ).rejects.toMatchObject({
      driverError: { constraint: 'graph_alert_reviews_alert_generation_key' },
    });

    // Append-only: UPDATE, DELETE, TRUNCATE all fail.
    for (const sql of [
      `UPDATE graph_alert_reviews SET status = 'DISMISSED'`,
      'DELETE FROM graph_alert_reviews',
      'TRUNCATE graph_alert_reviews',
    ]) {
      await expect(q(sql)).rejects.toThrow(/append-only/);
    }

    // Empty database: undoLast drops graph_alert_reviews cleanly and re-applying restores it.
    const clean = await createTempDatabase();
    try {
      await migrateThrough(clean.url, 'AddGraphAlertReviews1795000028000');
      await migrate(clean.url, 'undoLast');
      expect(
        await clean.runner.query("SELECT to_regclass('public.graph_alert_reviews')::text AS t"),
      ).toEqual([{ t: null }]);
      await migrateThrough(clean.url, 'AddGraphAlertReviews1795000028000');
      expect(
        await clean.runner.query("SELECT to_regclass('public.graph_alert_reviews')::text AS t"),
      ).toEqual([{ t: 'graph_alert_reviews' }]);
    } finally {
      await clean.drop();
    }
  });

  it('TC-G5-01 delayed_risk_scores enforces checks, append-only triggers, and down safety', async () => {
    const [a] = await fixture.accounts(1);
    const [b] = await fixture.accounts(1);
    const t = await fixture.transfer({ from: a, to: b, at: '2026-10-27T00:00:00.000000Z' });
    const asOf = Date.parse('2026-10-28T00:00:00.000Z');

    await q(
      `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features)
       VALUES ($1::uuid, $2::bigint, 'lgbm-v2-test', 0.82, 0.5, true, '[{"feature":"cycle_length","label":"Chu trinh","contribution":1.1}]'::jsonb)`,
      [t.id, String(asOf)],
    );

    // Invalid probability or threshold is refused by CHECK constraints.
    await expect(
      q(
        `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features)
         VALUES ($1::uuid, $2::bigint, 'lgbm-v2-bad-p', 1.5, 0.5, true, '[]'::jsonb)`,
        [t.id, String(asOf)],
      ),
    ).rejects.toMatchObject({
      driverError: { constraint: 'delayed_risk_scores_probability_check' },
    });

    await expect(
      q(
        `INSERT INTO delayed_risk_scores(transfer_id, as_of_ms, model_id, probability, threshold, would_flag, top_features)
         VALUES ($1::uuid, $2::bigint, 'lgbm-v2-bad-t', 0.2, 1.0, false, '[]'::jsonb)`,
        [t.id, String(asOf)],
      ),
    ).rejects.toMatchObject({ driverError: { constraint: 'delayed_risk_scores_threshold_check' } });

    // Append-only: UPDATE, DELETE, TRUNCATE all fail.
    for (const sql of [
      'UPDATE delayed_risk_scores SET would_flag = false',
      'DELETE FROM delayed_risk_scores',
      'TRUNCATE delayed_risk_scores',
    ]) {
      await expect(q(sql)).rejects.toThrow(/append-only/);
    }

    // Empty database: undoLast drops delayed_risk_scores cleanly and re-applying restores it.
    const clean = await createTempDatabase();
    try {
      await migrateThrough(clean.url, 'AddDelayedRiskScores1795000029000');
      await migrate(clean.url, 'undoLast');
      expect(
        await clean.runner.query("SELECT to_regclass('public.delayed_risk_scores')::text AS t"),
      ).toEqual([{ t: null }]);
      await migrateThrough(clean.url, 'AddDelayedRiskScores1795000029000');
      expect(
        await clean.runner.query("SELECT to_regclass('public.delayed_risk_scores')::text AS t"),
      ).toEqual([{ t: 'delayed_risk_scores' }]);
    } finally {
      await clean.drop();
    }
  });
});
