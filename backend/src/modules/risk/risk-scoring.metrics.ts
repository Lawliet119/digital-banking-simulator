import { Counter, register } from 'prom-client';
import type { RiskLevel } from './risk-level';
import type { RuleId } from './rules/rule';

/**
 * The counters of the scoring half of risk (BL-204, BL-207, BL-046, DBS-187). `MetricsService` turns
 * them into CloudWatch metrics (`DBS/Backend`): the label `rule` becomes the dimension `Rule`,
 * `risk_level` becomes `RiskLevel`. Neither can hold data about a person: a value outside the fixed
 * sets below is written as `unknown`, so a bug cannot put an id or an amount on a metric.
 */
export const RULE_ERROR_METRIC = 'risk_rule_error_total';
export const DECISION_METRIC = 'risk_decision_total';
/** DBS-187: one increment per fraud flag written, by risk level. */
export const FLAG_METRIC = 'risk_flag_total';

const RULE_IDS: readonly RuleId[] = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
const UNKNOWN = 'unknown';

function sharedCounter<L extends string>(name: string, help: string, labels: L[]): Counter<L> {
  const existing = register.getSingleMetric(name);
  if (existing instanceof Counter) return existing;
  return new Counter({ name, help, labelNames: labels, registers: [register] });
}

const ruleErrors = sharedCounter(
  RULE_ERROR_METRIC,
  'Evaluations of a risk rule that threw or returned an invalid result',
  ['rule'],
);
const decisions = sharedCounter(DECISION_METRIC, 'Risk decisions recorded (one per transfer)', []);

export type FlagLevel = Exclude<RiskLevel, 'LOW'>;
const FLAG_LEVELS: readonly string[] = ['MEDIUM', 'HIGH'];
const flags = sharedCounter(FLAG_METRIC, 'Fraud flags written, by risk level', ['risk_level']);

/** One flag written by the delivery that won the claim of its transfer (never LOW, never a duplicate). */
export function countFlag(level: FlagLevel): void {
  flags.inc({ risk_level: FLAG_LEVELS.includes(level) ? level : UNKNOWN });
}

/** One failed evaluation of rule `rule` (every receive of a failing message counts once). */
export function countRuleError(rule: RuleId): void {
  ruleErrors.inc({ rule: RULE_IDS.includes(rule) ? rule : UNKNOWN });
}

/** One decision recorded by the delivery that won the claim of its transfer. */
export function countDecision(): void {
  decisions.inc();
}
