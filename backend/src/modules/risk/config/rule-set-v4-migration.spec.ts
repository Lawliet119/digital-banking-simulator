import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { QueryRunner } from 'typeorm';
import { AddRuleSetV41795000023000 } from '@database/migrations/1795000023000-AddRuleSetV4';
import { validateRiskConfig } from '../risk-config-validation';
import { parseRuleSet } from './rule-set';

/** The same JSON with every object's keys in sorted order: equality must not depend on key order. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v as Record<string, unknown>)
              .sort(([a], [b]) => (a < b ? -1 : 1))
              .map(([k, x]) => [k, sort(x)]),
          )
        : v;
  return JSON.stringify(sort(value));
}

interface Call {
  sql: string;
  args?: unknown[];
}

/** A QueryRunner that records statements; `used` is what the "rows under version 2" count returns. */
function fakeRunner(options: { transaction?: boolean; isolation?: string; used?: string }) {
  const calls: Call[] = [];
  const runner = {
    isTransactionActive: options.transaction ?? true,
    query: (sql: string, args?: unknown[]): Promise<unknown> => {
      calls.push({ sql, args });
      if (sql.includes('transaction_isolation'))
        return Promise.resolve([{ isolation: options.isolation ?? 'read committed' }]);
      if (sql.includes('AS used')) return Promise.resolve([{ used: options.used ?? '0' }]);
      return Promise.resolve([]);
    },
  };
  return { runner: runner as unknown as QueryRunner, calls };
}

const V4_FILE = resolve(__dirname, '../evaluation/configs/v4.json');

describe('ML M0 migration AddRuleSetV4 (rule set version 2)', () => {
  it('TC-ML0-01 the config written by the migration is exactly evaluation/configs/v4.json', async () => {
    const { runner, calls } = fakeRunner({});
    await new AddRuleSetV41795000023000().up(runner);
    const insert = calls.find(c => c.sql.includes('INSERT INTO public.risk_rule_sets'));
    expect(insert).toBeDefined();
    expect(insert!.sql).toContain('VALUES (2, $1::jsonb, NULL)');
    const written = JSON.parse(insert!.args![0] as string) as unknown;
    const file = JSON.parse(readFileSync(V4_FILE, 'utf8')) as unknown;
    expect(canonical(written)).toBe(canonical(file));
    expect(calls[0].sql).toBe("SET LOCAL lock_timeout = '5s'");
  });

  it('TC-ML0-02 version 2 loads with the worker parser and passes the admin validation', async () => {
    const { runner, calls } = fakeRunner({});
    await new AddRuleSetV41795000023000().up(runner);
    const written = JSON.parse(
      calls.find(c => c.sql.includes('INSERT'))!.args![0] as string,
    ) as unknown;
    const set = parseRuleSet(2, written);
    expect(set.version).toBe(2);
    expect(set.thresholds).toEqual({ medium: 40, high: 70 });
    // The two differences from version 1: R1 fires from the third transfer (weight 40), R2 weighs 5.
    expect(set.rules.R1).toEqual({
      enabled: true,
      weight: 40,
      thresholds: { maxTransfers: 2, windowMinutes: 10 },
    });
    expect(set.rules.R2.weight).toBe(5);
    // The admin clones the current version to make the next one, so it must stay valid there too.
    expect(() => validateRiskConfig(written)).not.toThrow();
  });

  it('TC-ML0-03 down removes version 2 only with the append-only trigger lifted and restored', async () => {
    const { runner, calls } = fakeRunner({ used: '0' });
    await new AddRuleSetV41795000023000().down(runner);
    const sqls = calls.map(c => c.sql);
    const disable = sqls.findIndex(s => /DISABLE TRIGGER risk_rule_sets_append_only/.test(s));
    const del = sqls.findIndex(s => /DELETE FROM public\.risk_rule_sets WHERE version = 2/.test(s));
    const enable = sqls.findIndex(s => /ENABLE TRIGGER risk_rule_sets_append_only/.test(s));
    expect(disable).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(disable);
    expect(enable).toBeGreaterThan(del);
    // The count is taken under an exclusive lock, before anything is deleted.
    expect(sqls.findIndex(s => s.startsWith('LOCK TABLE'))).toBeLessThan(disable);
  });

  it('TC-ML0-04 down refuses when decisions or flags were written under version 2', async () => {
    const { runner, calls } = fakeRunner({ used: '3' });
    await expect(new AddRuleSetV41795000023000().down(runner)).rejects.toMatchObject({
      code: '55000',
      message: expect.stringContaining('Refusing to revert rule set v4') as unknown,
    });
    expect(calls.some(c => /DELETE|DISABLE TRIGGER/.test(c.sql))).toBe(false);
  });

  it('TC-ML0-05 down refuses outside a transaction and below READ COMMITTED', async () => {
    const none = fakeRunner({ transaction: false });
    await expect(new AddRuleSetV41795000023000().down(none.runner)).rejects.toMatchObject({
      code: '55000',
    });
    const strict = fakeRunner({ isolation: 'serializable' });
    await expect(new AddRuleSetV41795000023000().down(strict.runner)).rejects.toMatchObject({
      code: '55000',
    });
    expect(strict.calls.some(c => /DELETE|DISABLE TRIGGER/.test(c.sql))).toBe(false);
  });
});
