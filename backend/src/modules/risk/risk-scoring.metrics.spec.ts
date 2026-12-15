import { register } from 'prom-client';
import { LATENCY_BOUNDS_MS } from '@common/metrics/latency-histogram';
import { countDecision, countFlag, DECISION_METRIC, FLAG_METRIC } from './risk-scoring.metrics';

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

describe('risk scoring counters (BL-204)', () => {
  it('TC-204-04 countDecision counts every recorded decision, with no label', async () => {
    const before = await total(DECISION_METRIC);
    countDecision();
    countDecision();
    expect(await total(DECISION_METRIC)).toBe(before + 2);
    expect(labelNames(DECISION_METRIC)).toEqual([]);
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
