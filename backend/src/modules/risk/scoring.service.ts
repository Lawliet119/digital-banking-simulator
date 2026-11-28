import type { TransferCompleted } from '@common/events';
import type { Features, TransferEvent } from './features/feature-provider';
import { RiskRuleError } from './risk-rule-error';
import { countRuleError } from './risk-scoring.metrics';
import { levelOf, type RiskLevel } from './risk-level';
import { R1VelocityRule } from './rules/r1-velocity.rule';
import { R2UnusualAmountRule } from './rules/r2-unusual-amount.rule';
import { R3NewAccountLargeTransferRule } from './rules/r3-new-account-large-transfer.rule';
import { R4RoundTripRule } from './rules/r4-round-trip.rule';
import { R5FanOutRule } from './rules/r5-fan-out.rule';
import { R6DrainRule } from './rules/r6-drain.rule';
import type { RiskRule, RuleHit, RuleId, RuleParams } from './rules/rule';

const MAX_SCORE = 2_147_483_647;
const rules: readonly RiskRule[] = [
  new R1VelocityRule(),
  new R2UnusualAmountRule(),
  new R3NewAccountLargeTransferRule(),
  new R4RoundTripRule(),
  new R5FanOutRule(),
  new R6DrainRule(),
];

export interface ScoringConfig {
  readonly thresholds: { readonly medium: number; readonly high: number };
  readonly rules: Readonly<Record<RuleId, RuleParams>>;
}

export { levelOf, type RiskLevel } from './risk-level';

export interface ScoringResult {
  readonly hits: readonly RuleHit[];
  /** The sum of the weights of the rules that hit; the flag's score. */
  readonly score: number;
  readonly level: RiskLevel;
}

/**
 * Scores already-extracted facts with the six rules R1 to R6 and nothing else: no store is read and
 * no outside service is called. The score is the sum of the weights of the rules that hit.
 */
export class ScoringService {
  score(event: TransferCompleted, features: Features, config: ScoringConfig): ScoringResult | null {
    if (!event || (event.type as string) !== 'TRANSFER') return null;
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Invalid risk scoring configuration');
    }
    const medium = config.thresholds?.medium;
    const high = config.thresholds?.high;
    if (
      !Number.isSafeInteger(medium) ||
      !Number.isSafeInteger(high) ||
      medium < 1 ||
      high <= medium ||
      high > MAX_SCORE
    ) {
      throw new Error('Invalid risk level configuration');
    }
    if (!config.rules || typeof config.rules !== 'object' || Array.isArray(config.rules)) {
      throw new Error('Invalid risk rule configuration');
    }
    const hits: RuleHit[] = [];
    let score = 0;
    for (const rule of rules) {
      const params = config.rules[rule.id];
      if (!params || typeof params !== 'object' || Array.isArray(params)) {
        throw new Error('Invalid risk rule configuration');
      }
      let hit: RuleHit | null;
      try {
        hit = rule.evaluate(event as TransferEvent, features, params);
      } catch (error) {
        // The error is thrown, the consumer rolls back and retries; the wrapper only names the rule
        // so `risk_rule_error_total{rule}` can count it (BL-207 f).
        countRuleError(rule.id);
        throw new RiskRuleError(rule.id, 'threw', { cause: error });
      }
      if (hit === null) continue;
      if (
        typeof hit !== 'object' ||
        hit.id !== rule.id ||
        hit.weight !== params.weight ||
        typeof hit.explanation !== 'string' ||
        hit.explanation.length === 0
      ) {
        countRuleError(rule.id);
        throw new RiskRuleError(rule.id, 'invalid result');
      }
      score += hit.weight;
      if (!Number.isSafeInteger(score) || score < 0 || score > MAX_SCORE) {
        throw new Error('Risk rule score overflow');
      }
      hits.push(hit);
    }
    return { hits, score, level: levelOf(score, { medium, high }) };
  }
}
