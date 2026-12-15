import { Counter, register } from 'prom-client';
import type { ScoreLevel } from './ml/model-score';

/**
 * The counters of the scoring half of risk (BL-204, BL-046, DBS-187). `MetricsService` turns
 * them into CloudWatch metrics (`DBS/Backend`): the label `rule` becomes the dimension `Rule`,
 * `risk_level` becomes `RiskLevel`. Neither can hold data about a person: a value outside the fixed
 * sets below is written as `unknown`, so a bug cannot put an id or an amount on a metric.
 */
export const DECISION_METRIC = 'risk_decision_total';
/** DBS-187: one increment per fraud flag written, by risk level. */
export const FLAG_METRIC = 'risk_flag_total';

/** ML M4: transfers that got no model result, by reason. */
export const ML_ERROR_METRIC = 'risk_ml_error_total';

const ML_FAILURES: readonly string[] = ['model_missing', 'failed'];
const UNKNOWN = 'unknown';

function sharedCounter<L extends string>(name: string, help: string, labels: L[]): Counter<L> {
  const existing = register.getSingleMetric(name);
  if (existing instanceof Counter) return existing;
  return new Counter({ name, help, labelNames: labels, registers: [register] });
}

const decisions = sharedCounter(DECISION_METRIC, 'Risk decisions recorded (one per transfer)', []);

export type FlagLevel = Exclude<ScoreLevel, 'LOW'>;
const FLAG_LEVELS: readonly string[] = ['MEDIUM', 'HIGH'];
const flags = sharedCounter(FLAG_METRIC, 'Fraud flags written, by risk level', ['risk_level']);

const mlErrors = sharedCounter(
  ML_ERROR_METRIC,
  'Transfers scored without a model result, by reason',
  ['reason'],
);

/** One transfer that got no model result. A reason outside the fixed set is written as `unknown`. */
export function countMlError(reason: 'model_missing' | 'failed'): void {
  mlErrors.inc({ reason: ML_FAILURES.includes(reason) ? reason : UNKNOWN });
}

/** One flag written by the delivery that won the claim of its transfer (never LOW, never a duplicate). */
export function countFlag(level: FlagLevel): void {
  flags.inc({ risk_level: FLAG_LEVELS.includes(level) ? level : UNKNOWN });
}

/** One decision recorded by the delivery that won the claim of its transfer. */
export function countDecision(): void {
  decisions.inc();
}
