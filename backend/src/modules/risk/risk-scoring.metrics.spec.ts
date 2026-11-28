import { register } from 'prom-client';
import { LATENCY_BOUNDS_MS } from '@common/metrics/latency-histogram';
import {
  countDecision,
  countFlag,
  countRuleError,
  DECISION_METRIC,
  FLAG_METRIC,
  RULE_ERROR_METRIC,
} from './risk-scoring.metrics';

async function valueOf(metric: string, label: string, value: string): Promise<number> {
  const values = (await register.getSingleMetric(metric)?.get())?.values ?? [];
  return values.find(v => v.labels[label] === value)?.value ?? 0;
}
async function total(metric: string): Promise<number> {
  const values = (await register.getSingleMetric(metric)?.get())?.values ?? [];
  return values.reduce((sum, v) => sum + v.value, 0);
}
async function labelValues(metric: string): Promise<string[]> {
  const values = (await register.getSingleMetric(metric)?.get())?.values ?? [];
  return values.flatMap(v => Object.values(v.labels).map(String));
}
const labelNames = (metric: string) =>
  (register.getSingleMetric(metric) as unknown as { labelNames: string[] }).labelNames;

describe('risk scoring counters (BL-204, BL-207)', () => {
  it('TC-204-04 countDecision counts every recorded decision, with no label', async () => {
    const before = await total(DECISION_METRIC);
    countDecision();
    countDecision();
    expect(await total(DECISION_METRIC)).toBe(before + 2);
    expect(labelNames(DECISION_METRIC)).toEqual([]);
  });

  it('TC-204-05 a rule id that is not in the fixed set becomes "unknown": no id, e-mail or amount reaches a label', async () => {
    countRuleError('R3');
    countRuleError('user@example.com' as never);
    countRuleError('3f2b8c1e-9a4d-4e21-8c7a-1b2c3d4e5f60' as never);
    const allowed = new Set(['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'unknown']);
    for (const label of await labelValues(RULE_ERROR_METRIC)) expect(allowed.has(label)).toBe(true);
    expect(await valueOf(RULE_ERROR_METRIC, 'rule', 'unknown')).toBeGreaterThanOrEqual(2);
    expect(labelNames(RULE_ERROR_METRIC)).toEqual(['rule']);
  });

  it('TC-204-06 the SLO thresholds of the distributions are histogram bounds (5 s for transfer to flag)', () => {
    expect(LATENCY_BOUNDS_MS).toContain(5000);
  });
});

describe('risk_flag_total (DBS-187)', () => {
  it('TC-187-01 countFlag counts each level under its own label', async () => {
    for (const level of ['MEDIUM', 'HIGH'] as const) {
      const before = await valueOf(FLAG_METRIC, 'risk_level', level);
      countFlag(level);
      expect(await valueOf(FLAG_METRIC, 'risk_level', level)).toBe(before + 1);
    }
    expect(labelNames(FLAG_METRIC)).toEqual(['risk_level']);
  });

  it('TC-187-04 a level outside the fixed set becomes "unknown": no id or amount reaches a label', async () => {
    countFlag('user@example.com' as never);
    countFlag('20000000' as never);
    const allowed = new Set(['MEDIUM', 'HIGH', 'unknown']);
    for (const label of await labelValues(FLAG_METRIC)) expect(allowed.has(label)).toBe(true);
    expect(await valueOf(FLAG_METRIC, 'risk_level', 'unknown')).toBe(2);
  });
});
