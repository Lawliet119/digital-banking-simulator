import { InvalidRuleSetError, parseRuleSet } from './rule-set';

/**
 * The only rule set there is: the one score (ML M10, ADR-21). Versions 1 to 6 (six rules, shadow and three-mark
 * models) were removed; they stay in `risk_rule_sets` as history and are refused here.
 */
const T = 0.0031014794324192227;
const H = 0.9999798270803327;

const offRule = { enabled: false, weight: 0 };
const v7 = () =>
  ({
    mode: 'model_only',
    thresholds: { medium: 50, high: 80 },
    rules: { R1: offRule, R2: offRule, R3: offRule, R4: offRule, R5: offRule, R6: offRule },
    model: {
      enabled: true,
      modelId: 'lgbm-v5-20261205-s20261206',
      highThreshold: H,
      marks: [
        { hours: 0, threshold: T, role: 'FLAG' },
        { hours: 24, threshold: T, role: 'FLAG' },
        { hours: 168, threshold: T, role: 'FLAG' },
      ],
    },
  }) as Record<string, unknown> & {
    model: Record<string, unknown>;
    rules?: Record<string, Record<string, unknown>>;
  };

describe('parseRuleSet reads the one score (version 7)', () => {
  it('TC-M10-20 reads the model as the only scorer: every mark flags, one threshold, a HIGH threshold', () => {
    const set = parseRuleSet(7, v7());
    expect(set).toEqual({
      version: 7,
      model: {
        modelId: 'lgbm-v5-20261205-s20261206',
        highThreshold: H,
        marks: [
          { hours: 0, threshold: T, role: 'FLAG' },
          { hours: 24, threshold: T, role: 'FLAG' },
          { hours: 168, threshold: T, role: 'FLAG' },
        ],
      },
    });
  });

  it('TC-M10-21 the stored row of version 7 may keep the six legacy rules (off) or not have them at all', () => {
    const without = v7();
    delete without.rules;
    expect(parseRuleSet(7, without).model.marks).toHaveLength(3);
    expect(parseRuleSet(7, v7()).model.marks).toHaveLength(3);
  });

  it('TC-M10-22 refuses a legacy rule that is on or weighs something, and cuts other than 50 and 80', () => {
    const on = v7();
    on.rules!.R1 = { enabled: true, weight: 0 };
    expect(() => parseRuleSet(7, on)).toThrow('rules.R1');
    const weighed = v7();
    weighed.rules!.R3 = { enabled: false, weight: 5 };
    expect(() => parseRuleSet(7, weighed)).toThrow('rules.R3');
    expect(() => parseRuleSet(7, { ...v7(), thresholds: { medium: 40, high: 80 } })).toThrow(
      'thresholds',
    );
    expect(() => parseRuleSet(7, { ...v7(), thresholds: { medium: 50, high: 70 } })).toThrow(
      'thresholds',
    );
  });

  it('TC-M10-23 refuses a mark that cannot flag, marks with different thresholds, and a bad HIGH threshold', () => {
    const advisory = v7();
    (advisory.model.marks as Record<string, unknown>[])[0].role = 'ADVISORY';
    expect(() => parseRuleSet(7, advisory)).toThrow('model.marks[0].role');
    const split = v7();
    (split.model.marks as Record<string, unknown>[])[2].threshold = 0.5;
    expect(() => parseRuleSet(7, split)).toThrow('model.marks');
    for (const bad of [T, 0.0001, 1, 'x', undefined]) {
      expect(() =>
        parseRuleSet(7, { ...v7(), model: { ...v7().model, highThreshold: bad } }),
      ).toThrow('model.highThreshold');
    }
  });

  it('TC-M10-24 refuses marks out of order, a bad model id, a disabled or missing model and extra keys', () => {
    const order = v7();
    (order.model.marks as Record<string, unknown>[]).reverse();
    expect(() => parseRuleSet(7, order)).toThrow('model.marks[0].hours');
    expect(() => parseRuleSet(7, { ...v7(), model: { ...v7().model, modelId: '../x' } })).toThrow(
      'model.modelId',
    );
    expect(() => parseRuleSet(7, { ...v7(), model: { enabled: false } })).toThrow('model');
    const noModel = v7();
    delete (noModel as Record<string, unknown>).model;
    expect(() => parseRuleSet(7, noModel)).toThrow('model');
    expect(() => parseRuleSet(7, { ...v7(), model: { ...v7().model, extra: 1 } })).toThrow('model');
    expect(() => parseRuleSet(7, { ...v7(), ml: { enabled: false } })).toThrow('model');
    expect(() => parseRuleSet(7, { ...v7(), delayedMl: { enabled: false } })).toThrow('model');
  });

  it('TC-M10-25 refuses versions written before the one score: six rules, shadow and three-mark models', () => {
    const rulesOnly = {
      mode: 'rule_only',
      thresholds: { medium: 40, high: 70 },
      rules: { R1: { enabled: true, weight: 30, maxTransfers: 5, windowMinutes: 10 } },
    };
    expect(() => parseRuleSet(1, rulesOnly)).toThrow('mode');
    const { mode: _mode, ...noMode } = rulesOnly;
    expect(() => parseRuleSet(2, noMode)).toThrow('mode');
    const v6 = {
      ...v7(),
      mode: 'rule_only',
      model: {
        enabled: true,
        modelId: 'lgbm-v3-20261204',
        marks: [
          { hours: 0, threshold: 0.0016, role: 'ADVISORY' },
          { hours: 24, threshold: 0.0146, role: 'FLAG' },
          { hours: 168, threshold: 0.0146, role: 'FLAG' },
        ],
      },
    };
    expect(() => parseRuleSet(6, v6)).toThrow(InvalidRuleSetError);
  });

  it('TC-110-03 a bad shape is an error that names the field and never a value', () => {
    for (const bad of [null, [], 'x', 7]) {
      expect(() => parseRuleSet(7, bad)).toThrow('config');
    }
    for (const version of [0, -1, 1.5, 2_147_483_648, Number.NaN]) {
      expect(() => parseRuleSet(version, v7())).toThrow('version');
    }
    const leaked = { ...v7(), model: { ...v7().model, modelId: 'secret-value-99!' } };
    try {
      parseRuleSet(7, leaked);
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidRuleSetError);
      expect((error as Error).message).not.toContain('secret-value-99');
    }
  });
});
