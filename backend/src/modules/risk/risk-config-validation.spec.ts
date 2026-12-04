import { BadRequestException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import type { AuditService } from '@modules/audit';
import { parseRuleSet } from './config/rule-set';
import { RiskConfigHttpService } from './risk-config-http.service';
import { validateRiskConfig } from './risk-config-validation';

type Rules = Record<string, Record<string, unknown>>;
type Config = { mode: string; thresholds: Record<string, unknown>; rules: Rules } & Record<
  string,
  unknown
>;

const SEED: Config = {
  mode: 'rule_only',
  thresholds: { medium: 40, high: 70 },
  rules: {
    R1: { enabled: true, weight: 30, maxTransfers: 5, windowMinutes: 10 },
    R2: { enabled: true, weight: 25, medianMultiplier: 5, historyDays: 30, minHistory: 5 },
    R3: {
      enabled: true,
      weight: 35,
      maxAccountAgeHoursExclusive: 24,
      minAmountExclusive: '10000000',
    },
    R4: { enabled: true, weight: 20, reverseWindowMinutes: 60 },
    R5: {
      enabled: true,
      weight: 40,
      minNewRecipients: 5,
      windowMinutes: 60,
      noveltyDays: 30,
      sameOwnerExempt: true,
    },
    R6: {
      enabled: true,
      weight: 30,
      minBalancePercent: 90,
      minBalance: '1000000',
      sameOwnerExempt: true,
    },
  },
  ml: { enabled: false },
};
const clone = (): Config => structuredClone(SEED);

/** BL-188: every value a rule would throw on is refused before the write, one case per constraint. */
const REJECTED: [string, (rules: Rules) => void][] = [
  ['R1 windowMinutes is 10', r => (r.R1.windowMinutes = 11)],
  ['R1 maxTransfers is a non-negative integer', r => (r.R1.maxTransfers = -1)],
  ['R1 maxTransfers is a number', r => (r.R1.maxTransfers = '5')],
  ['R2 historyDays is 30', r => (r.R2.historyDays = 29)],
  ['R2 minHistory is at least 5', r => (r.R2.minHistory = 4)],
  ['R2 minHistory is an integer', r => (r.R2.minHistory = 5.5)],
  ['R2 multiplier has at most 2 decimals', r => (r.R2.medianMultiplier = 2.005)],
  ['R2 multiplier is positive', r => (r.R2.medianMultiplier = 0)],
  ['R2 multiplier is at most 1000', r => (r.R2.medianMultiplier = 1001)],
  ['R3 minAmountExclusive is a string', r => (r.R3.minAmountExclusive = 10_000_000)],
  ['R3 minAmountExclusive is valid money', r => (r.R3.minAmountExclusive = '10,5')],
  ['R3 minAmountExclusive is not negative', r => (r.R3.minAmountExclusive = '-1')],
  ['R3 age is at least 1 hour', r => (r.R3.maxAccountAgeHoursExclusive = 0)],
  ['R3 age is at most 87600 hours', r => (r.R3.maxAccountAgeHoursExclusive = 87_601)],
  ['R3 age is an integer', r => (r.R3.maxAccountAgeHoursExclusive = 24.5)],
  ['R4 window is at least 1', r => (r.R4.reverseWindowMinutes = 0)],
  ['R4 window is at most 60', r => (r.R4.reverseWindowMinutes = 61)],
  ['R4 window is an integer', r => (r.R4.reverseWindowMinutes = 30.5)],
  ['R5 windowMinutes is 60', r => (r.R5.windowMinutes = 30)],
  ['R5 noveltyDays is 30', r => (r.R5.noveltyDays = 7)],
  ['R5 minNewRecipients is at least 1', r => (r.R5.minNewRecipients = 0)],
  ['R5 sameOwnerExempt stays true', r => (r.R5.sameOwnerExempt = false)],
  ['R6 percent is at least 1', r => (r.R6.minBalancePercent = 0)],
  ['R6 percent is at most 100', r => (r.R6.minBalancePercent = 101)],
  ['R6 percent is an integer', r => (r.R6.minBalancePercent = 90.5)],
  ['R6 minBalance is a string', r => (r.R6.minBalance = 1_000_000)],
  ['R6 minBalance is positive', r => (r.R6.minBalance = '0')],
  ['R6 minBalance is valid money', r => (r.R6.minBalance = 'abc')],
  ['every rule needs its keys', r => delete r.R2.minHistory],
  ['no unknown key', r => (r.R4.extra = 1)],
  ['weight is within int4', r => (r.R1.weight = 2_147_483_647)],
];

describe('BL-188 validateRiskConfig (the write boundary of UC-12)', () => {
  it('accepts the seed configuration unchanged', () => {
    const config = clone();
    expect(validateRiskConfig(config)).toBe(config);
  });

  it.each(REJECTED)('rejects: %s', (_name, mutate) => {
    const config = clone();
    mutate(config.rules);
    expect(() => validateRiskConfig(config)).toThrow(BadRequestException);
    expect(() => validateRiskConfig(config)).toThrow('Invalid risk configuration');
  });

  it.each(REJECTED.filter(([name]) => !/needs its keys|unknown key/.test(name)))(
    'rejects while the rule is switched off: %s',
    (_name, mutate) => {
      const config = clone();
      mutate(config.rules);
      for (const rule of Object.values(config.rules)) rule.enabled = false;
      expect(() => validateRiskConfig(config)).toThrow(BadRequestException);
    },
  );

  it('uses the worker read check: nothing the API accepts is refused by parseRuleSet', () => {
    const accepted = clone();
    accepted.rules.R2.medianMultiplier = 2.5;
    accepted.rules.R4.reverseWindowMinutes = 1;
    accepted.rules.R6.minBalancePercent = 100;
    accepted.rules.R3.maxAccountAgeHoursExclusive = 87_600;
    validateRiskConfig(accepted);
    expect(() => parseRuleSet(1, accepted)).not.toThrow();
  });

  it('refuses what parseRuleSet refuses, whatever the rule list says', () => {
    for (const [, mutate] of REJECTED) {
      const config = clone();
      mutate(config.rules);
      let readerRefuses = false;
      try {
        parseRuleSet(1, config);
      } catch {
        readerRefuses = true;
      }
      // The write boundary is at least as strict as the read check.
      if (readerRefuses) expect(() => validateRiskConfig(config)).toThrow(BadRequestException);
    }
  });
});

describe('BL-188 RiskConfigHttpService.create writes nothing for a refused configuration', () => {
  it('rejects before it opens a transaction', async () => {
    const run = jest.fn();
    const service = new RiskConfigHttpService(
      {} as DataSource,
      { run } as unknown as TransactionService,
      {} as AuditService,
    );
    const config = clone();
    config.rules.R3.minAmountExclusive = 10_000_000;
    await expect(service.create(config, 'actor', 'corr')).rejects.toThrow(BadRequestException);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('ML M4 validateRiskConfig accepts the shadow block and nothing looser', () => {
  const shadow = { enabled: true, shadow: true, modelId: 'lgbm-v1-20261202', threshold: 0.0054 };
  const withMl = (ml: unknown): Config => ({ ...clone(), ml });

  it('TC-ML4-33 accepts ml.enabled false and the shadow block of a model that ships with this build', () => {
    expect(() => validateRiskConfig(withMl({ enabled: false }))).not.toThrow();
    expect(validateRiskConfig(withMl(shadow)).ml).toEqual(shadow);
  });

  it('TC-ML4-34 refuses a model this build does not ship, however well-formed the block is', () => {
    expect(() => validateRiskConfig(withMl({ ...shadow, modelId: 'lgbm-v9-19990101' }))).toThrow(
      BadRequestException,
    );
    expect(() =>
      validateRiskConfig(withMl({ ...shadow, modelId: '../models/lgbm-v1-20261202' })),
    ).toThrow(BadRequestException);
  });

  it('TC-ML4-35 refuses every malformed shadow block', () => {
    const bad: unknown[] = [
      'on',
      [],
      null,
      { enabled: 'true' },
      { enabled: true },
      { ...shadow, shadow: false },
      { ...shadow, shadow: undefined },
      { ...shadow, threshold: 0 },
      { ...shadow, threshold: 1 },
      { ...shadow, threshold: '0.5' },
      { ...shadow, extra: true },
      { enabled: false, modelId: 'lgbm-v1-20261202' },
      { enabled: false, shadow: true },
    ];
    for (const ml of bad) {
      expect([
        ml,
        (() => {
          try {
            validateRiskConfig(withMl(ml));
            return 'accepted';
          } catch {
            return 'refused';
          }
        })(),
      ]).toEqual([ml, 'refused']);
    }
  });

  it('TC-ML4-36 every ml block the write boundary accepts is one the worker reads', () => {
    for (const ml of [{ enabled: false }, shadow]) {
      const config = validateRiskConfig(withMl(ml));
      expect(() => parseRuleSet(3, config)).not.toThrow();
    }
  });
});

describe('ML M7 validateRiskConfig accepts a live delayedMl block and keeps ml shadow only', () => {
  const delayed = { enabled: true, shadow: true, modelId: 'lgbm-v2-20261203', threshold: 0.105 };
  const withDelayed = (block: unknown): Config => ({ ...clone(), delayedMl: block });

  it('TC-M7-72 accepts delayedMl in shadow and live mode, and a live block is one the worker reads', () => {
    for (const block of [delayed, { ...delayed, shadow: false }]) {
      const config = validateRiskConfig(withDelayed(block));
      expect(config.delayedMl).toEqual(block);
      expect(() => parseRuleSet(5, config)).not.toThrow();
    }
  });

  it('TC-M7-73 refuses a delayedMl block of a model this build does not ship, or a malformed one', () => {
    for (const block of [
      { ...delayed, modelId: 'lgbm-v9-19990101' },
      { ...delayed, shadow: 'no' },
      { ...delayed, threshold: 0 },
      { enabled: true },
    ]) {
      expect(() => validateRiskConfig(withDelayed(block))).toThrow(BadRequestException);
    }
  });
});
