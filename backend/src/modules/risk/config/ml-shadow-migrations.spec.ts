import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QueryRunner } from 'typeorm';
import { AddRuleSetV41795000023000 } from '@database/migrations/1795000023000-AddRuleSetV4';
import { AddMlDecisionColumns1795000024000 } from '@database/migrations/1795000024000-AddMlDecisionColumns';
import { AddRuleSetMlShadow1795000025000 } from '@database/migrations/1795000025000-AddRuleSetMlShadow';
import { AddRuleSetDelayedMlV21795000030000 } from '@database/migrations/1795000030000-AddRuleSetDelayedMlV2';
import { AddFraudFlagDelayedMlSource1795000031000 } from '@database/migrations/1795000031000-AddFraudFlagDelayedMlSource';
import { AddRuleSetDelayedMlLive1795000032000 } from '@database/migrations/1795000032000-AddRuleSetDelayedMlLive';
import { validateRiskConfig } from '../risk-config-validation';
import { MlModelRegistry } from '../ml/ml-model-registry';
import { parseRuleSet } from './rule-set';

interface Call {
  sql: string;
  args?: unknown[];
}

/** A QueryRunner that records statements; `used` is what the "rows under version 3 / with a model result" count returns. */
function fakeRunner(options: { transaction?: boolean; isolation?: string; used?: string } = {}) {
  const calls: Call[] = [];
  const runner = {
    isTransactionActive: options.transaction ?? true,
    query: (sql: string, args?: unknown[]): Promise<unknown> => {
      calls.push({ sql, args });
      if (sql.includes('transaction_isolation')) {
        return Promise.resolve([{ isolation: options.isolation ?? 'read committed' }]);
      }
      if (sql.includes('AS used')) return Promise.resolve([{ used: options.used ?? '0' }]);
      return Promise.resolve([]);
    },
  };
  return { runner: runner as unknown as QueryRunner, calls };
}

async function configWritten(migration: { up(q: QueryRunner): Promise<void> }, version: number) {
  const { runner, calls } = fakeRunner();
  await migration.up(runner);
  const insert = calls.find(c => c.sql.includes('INSERT INTO public.risk_rule_sets'));
  expect(insert).toBeDefined();
  expect(insert!.sql).toContain(`VALUES (${version}, $1::jsonb, NULL)`);
  return JSON.parse(insert!.args![0] as string) as Record<string, unknown>;
}

describe('ML M4 migration AddRuleSetMlShadow (rule set version 3)', () => {
  it('TC-ML4-50 version 3 is version 2 with only the ml block changed, from disabled to shadow', async () => {
    const v2 = await configWritten(new AddRuleSetV41795000023000(), 2);
    const v3 = await configWritten(new AddRuleSetMlShadow1795000025000(), 3);
    expect(v2.ml).toEqual({ enabled: false });
    const { ml, ...restOfV3 } = v3;
    const { ml: _v2ml, ...restOfV2 } = v2;
    expect(restOfV3).toEqual(restOfV2); // rules, weights, thresholds, mode: identical
    expect(ml).toEqual({
      enabled: true,
      shadow: true,
      modelId: 'lgbm-v1-20261202',
      threshold: 0.005394810875904343,
    });
  });

  it('TC-ML4-51 version 3 loads with the worker parser, passes the admin validation, and names a model that ships', async () => {
    const v3 = await configWritten(new AddRuleSetMlShadow1795000025000(), 3);
    const set = parseRuleSet(3, v3);
    expect(set.ml).toEqual({ modelId: 'lgbm-v1-20261202', threshold: 0.005394810875904343 });
    expect(() => validateRiskConfig(v3)).not.toThrow();
    // Same scoring thresholds and rules as version 2: shadow cannot change a score or a level.
    const v2 = parseRuleSet(2, await configWritten(new AddRuleSetV41795000023000(), 2));
    expect(set.rules).toEqual(v2.rules);
    expect(set.thresholds).toEqual(v2.thresholds);
  });

  it('TC-ML4-52 the threshold written is the one the model file carries, and the file name is its id', async () => {
    const v3 = await configWritten(new AddRuleSetMlShadow1795000025000(), 3);
    const ml = v3.ml as { modelId: string; threshold: number };
    const registry = MlModelRegistry.load();
    const model = registry.get(ml.modelId);
    expect(model).toBeDefined();
    expect(model!.meta.threshold).toBe(ml.threshold);
    const metrics = JSON.parse(
      readFileSync(
        join(
          __dirname,
          '../../../../../docs/components/risk/evidence/ml-metrics-lgbm-v1-20261202.json',
        ),
        'utf8',
      ),
    ) as { modelId: string; threshold: number };
    expect(metrics.modelId).toBe(ml.modelId);
    expect(metrics.threshold).toBe(ml.threshold);
  });

  it('TC-ML4-53 up sets a lock timeout first and inserts exactly one row', async () => {
    const { runner, calls } = fakeRunner();
    await new AddRuleSetMlShadow1795000025000().up(runner);
    expect(calls[0].sql).toBe("SET LOCAL lock_timeout = '5s'");
    expect(calls.filter(c => c.sql.includes('INSERT'))).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });

  it('TC-ML4-54 down refuses outside a transaction, outside READ COMMITTED, and while rows use version 3', async () => {
    const migration = new AddRuleSetMlShadow1795000025000();
    await expect(migration.down(fakeRunner({ transaction: false }).runner)).rejects.toMatchObject({
      code: '55000',
    });
    await expect(
      migration.down(fakeRunner({ isolation: 'repeatable read' }).runner),
    ).rejects.toMatchObject({ code: '55000' });
    const used = fakeRunner({ used: '4' });
    await expect(migration.down(used.runner)).rejects.toMatchObject({ code: '55000' });
    expect(used.calls.some(c => c.sql.includes('DELETE'))).toBe(false);
  });

  it('TC-ML4-55 down removes version 3 only, with the append-only trigger lifted for that one statement', async () => {
    const { runner, calls } = fakeRunner();
    await new AddRuleSetMlShadow1795000025000().down(runner);
    const statements = calls.map(c => c.sql);
    const lift = statements.findIndex(s =>
      s.includes('DISABLE TRIGGER risk_rule_sets_append_only'),
    );
    const del = statements.findIndex(s =>
      s.includes('DELETE FROM public.risk_rule_sets WHERE version = 3'),
    );
    const restore = statements.findIndex(s =>
      s.includes('ENABLE TRIGGER risk_rule_sets_append_only'),
    );
    expect(lift).toBeGreaterThan(-1);
    expect(del).toBe(lift + 1);
    expect(restore).toBe(del + 1);
    expect(statements.filter(s => s.includes('DELETE'))).toHaveLength(1);
  });
});

describe('ML M4 migration AddMlDecisionColumns (risk_decisions.ml_*)', () => {
  it('TC-ML4-56 up adds the three columns and every named constraint, in one ALTER', async () => {
    const { runner, calls } = fakeRunner();
    await new AddMlDecisionColumns1795000024000().up(runner);
    expect(calls[0].sql).toBe("SET LOCAL lock_timeout = '5s'");
    const alter = calls[1].sql;
    expect(calls).toHaveLength(2);
    for (const fragment of [
      'ADD COLUMN ml_model_id text',
      'ADD COLUMN ml_probability double precision',
      'ADD COLUMN ml_top_features jsonb',
      'risk_decisions_ml_model_id_check',
      'risk_decisions_ml_probability_check',
      'ml_probability >= 0 AND ml_probability <= 1',
      'risk_decisions_ml_top_features_check',
      'BETWEEN 1 AND 3',
      'risk_decisions_ml_all_or_none',
      'IN (0, 3)',
    ]) {
      expect(alter).toContain(fragment);
    }
    // Only adds: no trigger, no UPDATE, no other table.
    expect(alter).not.toMatch(/TRIGGER|UPDATE |DROP /);
    expect(alter.match(/public\.\w+/g)).toEqual(['public.risk_decisions']);
  });

  it('TC-ML4-57 down refuses outside a transaction, outside READ COMMITTED and while a decision carries a model result', async () => {
    const migration = new AddMlDecisionColumns1795000024000();
    await expect(migration.down(fakeRunner({ transaction: false }).runner)).rejects.toMatchObject({
      code: '55000',
    });
    await expect(
      migration.down(fakeRunner({ isolation: 'serializable' }).runner),
    ).rejects.toMatchObject({ code: '55000' });
    const used = fakeRunner({ used: '1' });
    await expect(migration.down(used.runner)).rejects.toMatchObject({ code: '55000' });
    expect(used.calls.some(c => c.sql.includes('DROP COLUMN'))).toBe(false);
  });

  it('TC-ML4-58 down drops exactly the three columns once nothing carries a model result', async () => {
    const { runner, calls } = fakeRunner();
    await new AddMlDecisionColumns1795000024000().down(runner);
    const drop = calls.find(c => c.sql.includes('DROP COLUMN'));
    expect(drop).toBeDefined();
    expect(drop!.sql.match(/DROP COLUMN \w+/g)).toEqual([
      'DROP COLUMN ml_model_id',
      'DROP COLUMN ml_probability',
      'DROP COLUMN ml_top_features',
    ]);
    expect(calls.some(c => c.sql.includes('LOCK TABLE public.risk_decisions'))).toBe(true);
  });
});

describe('ML M7 migration AddRuleSetDelayedMlV2 (rule set version 4)', () => {
  it('TC-M7-50 version 4 equals version 3 plus delayedMl shadow for lgbm-v2-20261203', async () => {
    const v3 = await configWritten(new AddRuleSetMlShadow1795000025000(), 3);
    const v4 = await configWritten(new AddRuleSetDelayedMlV21795000030000(), 4);
    const { delayedMl, ...restOfV4 } = v4;
    expect(restOfV4).toEqual(v3);
    expect(delayedMl).toEqual({
      enabled: true,
      shadow: true,
      modelId: 'lgbm-v2-20261203',
      threshold: 0.006686610204244068,
    });
  });

  it('TC-M7-51 version 4 passes parseRuleSet, validateRiskConfig, and matches shipped v2 model metadata', async () => {
    const v4 = await configWritten(new AddRuleSetDelayedMlV21795000030000(), 4);
    const parsed = parseRuleSet(4, v4);
    expect(parsed.delayedMl).toEqual({
      modelId: 'lgbm-v2-20261203',
      threshold: 0.006686610204244068,
      live: false,
    });
    expect(() => validateRiskConfig(v4)).not.toThrow();

    const registry = MlModelRegistry.load();
    const model = registry.get('lgbm-v2-20261203');
    expect(model).toBeDefined();
    expect(model!.meta.featureVersion).toBe(2);
    expect(model!.meta.threshold).toBe(0.10508542398757115);
  });

  it('TC-M7-52 down refuses outside a transaction, outside READ COMMITTED, or while rows use version 4', async () => {
    const migration = new AddRuleSetDelayedMlV21795000030000();
    await expect(migration.down(fakeRunner({ transaction: false }).runner)).rejects.toMatchObject({
      code: '55000',
    });
    await expect(
      migration.down(fakeRunner({ isolation: 'repeatable read' }).runner),
    ).rejects.toMatchObject({ code: '55000' });
    const used = fakeRunner({ used: '2' });
    await expect(migration.down(used.runner)).rejects.toMatchObject({ code: '55000' });
    expect(used.calls.some(c => c.sql.includes('DELETE'))).toBe(false);
  });
});

describe('ML M7 migration AddRuleSetDelayedMlLive (rule set version 5)', () => {
  it('TC-M7-60 version 5 equals version 4 except that delayedMl is live with the frozen threshold', async () => {
    const v4 = await configWritten(new AddRuleSetDelayedMlV21795000030000(), 4);
    const v5 = await configWritten(new AddRuleSetDelayedMlLive1795000032000(), 5);
    const { delayedMl: d4, ...restOfV4 } = v4;
    const { delayedMl: d5, ...restOfV5 } = v5;
    expect(restOfV5).toEqual(restOfV4); // rules, weights, thresholds and the t=0 ml block: identical
    expect(d4).toMatchObject({ shadow: true });
    expect(d5).toEqual({
      enabled: true,
      shadow: false,
      modelId: 'lgbm-v2-20261203',
      threshold: 0.10508542398757115,
    });
  });

  it('TC-M7-61 version 5 passes parseRuleSet and validateRiskConfig, and its threshold is the one the model file carries', async () => {
    const v5 = await configWritten(new AddRuleSetDelayedMlLive1795000032000(), 5);
    expect(parseRuleSet(5, v5).delayedMl).toEqual({
      modelId: 'lgbm-v2-20261203',
      threshold: 0.10508542398757115,
      live: true,
    });
    expect(() => validateRiskConfig(v5)).not.toThrow();
    const model = MlModelRegistry.load().get('lgbm-v2-20261203');
    expect(model!.meta.threshold).toBe((v5.delayedMl as { threshold: number }).threshold);
  });

  it('TC-M7-62 down refuses outside a transaction, outside READ COMMITTED, or while rows use version 5', async () => {
    const migration = new AddRuleSetDelayedMlLive1795000032000();
    await expect(migration.down(fakeRunner({ transaction: false }).runner)).rejects.toThrow(
      /outside a transaction/,
    );
    await expect(migration.down(fakeRunner({ isolation: 'serializable' }).runner)).rejects.toThrow(
      /READ COMMITTED/,
    );
    await expect(migration.down(fakeRunner({ used: '1' }).runner)).rejects.toThrow(/version 5/);
    const { runner, calls } = fakeRunner();
    await migration.down(runner);
    expect(
      calls.some(c => c.sql.includes('DELETE FROM public.risk_rule_sets WHERE version = 5')),
    ).toBe(true);
  });
});

describe('ML M7 migration AddFraudFlagDelayedMlSource', () => {
  it('TC-M7-63 up adds the source and evidence columns, the outcome, and rewrites both invariants for RULES flags only', async () => {
    const { runner, calls } = fakeRunner();
    await new AddFraudFlagDelayedMlSource1795000031000().up(runner);
    const sql = calls.map(c => c.sql).join('\n');
    expect(sql).toContain("ADD COLUMN source text NOT NULL DEFAULT 'RULES'");
    expect(sql).toContain("fraud_flags_source_check CHECK (source IN ('RULES', 'DELAYED_ML_V2'))");
    expect(sql).toContain("risk_level = 'MEDIUM'"); // a model flag is MEDIUM
    expect(sql).toContain("WHERE f.transfer_id = tid AND f.source = 'RULES'");
    expect(sql).toContain("IF NEW.source <> 'RULES' THEN");
    expect(sql).toContain("flag_outcome IN ('SHADOW', 'NONE', 'OPENED', 'CONFIRMED')");
  });

  it('TC-M7-64 down refuses outside a transaction, outside READ COMMITTED, or while a model flag or outcome exists, then restores the old invariants', async () => {
    const migration = new AddFraudFlagDelayedMlSource1795000031000();
    await expect(migration.down(fakeRunner({ transaction: false }).runner)).rejects.toThrow(
      /outside a transaction/,
    );
    await expect(migration.down(fakeRunner({ isolation: 'serializable' }).runner)).rejects.toThrow(
      /READ COMMITTED/,
    );
    await expect(migration.down(fakeRunner({ used: '2' }).runner)).rejects.toThrow(/recorded/);
    const { runner, calls } = fakeRunner();
    await migration.down(runner);
    const sql = calls.map(c => c.sql).join('\n');
    expect(sql).toContain('DROP COLUMN source');
    expect(sql).not.toContain("f.source = 'RULES'"); // the old rule-hits check judges every flag again
  });
});
