import { InvalidRuleSetError, parseRuleSet } from './rule-set';

/** Version 1 as the DBS-58 migration seeds it. */
const SEED_V1 = {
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

const clone = (): typeof SEED_V1 => JSON.parse(JSON.stringify(SEED_V1)) as typeof SEED_V1;

describe('DBS-110 parseRuleSet', () => {
  it('TC-110-01 maps the seed to rule parameters: weight and switch apart, the rest as thresholds', () => {
    const set = parseRuleSet(1, SEED_V1);
    expect(set.version).toBe(1);
    expect(set.thresholds).toEqual({ medium: 40, high: 70 });
    expect(set.rules.R1).toEqual({
      enabled: true,
      weight: 30,
      thresholds: { maxTransfers: 5, windowMinutes: 10 },
    });
    expect(set.rules.R2.thresholds).toEqual({
      medianMultiplier: 5,
      historyDays: 30,
      minHistory: 5,
    });
    expect(set.rules.R3.thresholds).toEqual({
      maxAccountAgeHoursExclusive: 24,
      minAmountExclusive: '10000000',
    });
    expect(set.rules.R5.thresholds).toEqual({
      minNewRecipients: 5,
      windowMinutes: 60,
      noveltyDays: 30,
    });
    expect(set.rules.R6.thresholds).toEqual({ minBalancePercent: 90, minBalance: '1000000' });
    expect(Object.keys(set).sort()).toEqual(['rules', 'thresholds', 'version']);
  });

  it('TC-110-01 a version without mode scores the same, and a disabled rule keeps its weight', () => {
    const raw = clone() as unknown as Record<string, unknown>;
    delete raw.mode;
    (raw.rules as typeof SEED_V1.rules).R4.enabled = false;
    const set = parseRuleSet(2, raw);
    expect(set.rules.R4).toEqual({
      enabled: false,
      weight: 20,
      thresholds: { reverseWindowMinutes: 60 },
    });
  });

  it('TC-110-02 keys of versions from before rules-only scoring (mode, ai) are ignored, never fatal', () => {
    for (const [ai, mode] of [
      [{ provider: 'openai', model: 'm', threshold: 0.9, weight: 40 }, 'rules_with_external_ai'],
      ['junk', 'rule_only'],
      [undefined, 'hybrid'],
    ] as const) {
      const set = parseRuleSet(3, { ...clone(), mode, ai });
      expect(Object.keys(set).sort()).toEqual(['rules', 'thresholds', 'version']);
      expect(set.rules.R1.weight).toBe(30);
    }
  });

  it('TC-110-03 a bad baseline is an error that names no value', () => {
    const bad: ((raw: ReturnType<typeof clone>) => void)[] = [
      raw => (raw.thresholds.medium = 0),
      raw => (raw.thresholds.high = 40),
      raw => (raw.thresholds.high = 2_147_483_648),
      raw => ((raw.thresholds as Record<string, unknown>).medium = '40'),
      raw => delete (raw.rules as Record<string, unknown>).R6,
      raw => ((raw.rules.R1 as Record<string, unknown>).enabled = 'yes'),
      raw => ((raw.rules.R1 as Record<string, unknown>).weight = -1),
      raw => ((raw.rules.R1 as Record<string, unknown>).weight = 2.5),
      raw => ((raw.rules.R1 as Record<string, unknown>).weight = 2_147_483_647),
      raw => ((raw.rules.R2 as Record<string, unknown>).medianMultiplier = { x: 1 }),
      raw => ((raw.rules.R2 as Record<string, unknown>).medianMultiplier = null),
      raw => ((raw.rules.R5 as Record<string, unknown>).sameOwnerExempt = false),
      raw => ((raw as Record<string, unknown>).rules = []),
    ];
    for (const mutate of bad) {
      const raw = clone();
      mutate(raw);
      expect(() => parseRuleSet(7, raw)).toThrow(InvalidRuleSetError);
    }
    expect(() => parseRuleSet(7, null)).toThrow(InvalidRuleSetError);
    expect(() => parseRuleSet(7, 'x')).toThrow(InvalidRuleSetError);
    expect(() => parseRuleSet(0, SEED_V1)).toThrow(InvalidRuleSetError);
    try {
      const raw = clone();
      raw.rules.R3.minAmountExclusive = 'secret-ish-value';
      (raw.rules.R1 as Record<string, unknown>).weight = 'leak-me';
      parseRuleSet(7, raw);
    } catch (error) {
      expect((error as Error).message).not.toMatch(/leak-me|secret-ish/);
    }
  });

  it('BL-208 each rule has a schema: required keys, string money, value domains (H9)', () => {
    type Mutation = [string, (rules: Record<string, Record<string, unknown>>) => void];
    const bad: Mutation[] = [
      ['R1 maxTransfers missing', r => delete r.R1.maxTransfers],
      ['R1 maxTransfers negative', r => (r.R1.maxTransfers = -1)],
      ['R1 windowMinutes 11', r => (r.R1.windowMinutes = 11)],
      ['R2 historyDays 31', r => (r.R2.historyDays = 31)],
      ['R2 minHistory 4', r => (r.R2.minHistory = 4)],
      ['R2 multiplier 3 decimals', r => (r.R2.medianMultiplier = 1.005)],
      ['R2 multiplier 0', r => (r.R2.medianMultiplier = 0)],
      ['R3 minAmountExclusive number', r => (r.R3.minAmountExclusive = 10_000_000)],
      ['R3 minAmountExclusive junk', r => (r.R3.minAmountExclusive = '1e7')],
      ['R3 minAmountExclusive missing', r => delete r.R3.minAmountExclusive],
      ['R3 age 0', r => (r.R3.maxAccountAgeHoursExclusive = 0)],
      ['R3 age 87601', r => (r.R3.maxAccountAgeHoursExclusive = 87_601)],
      ['R3 age fraction', r => (r.R3.maxAccountAgeHoursExclusive = 1.5)],
      ['R4 window 0', r => (r.R4.reverseWindowMinutes = 0)],
      ['R4 window 61', r => (r.R4.reverseWindowMinutes = 61)],
      ['R4 window fraction', r => (r.R4.reverseWindowMinutes = 1.5)],
      ['R5 windowMinutes 59', r => (r.R5.windowMinutes = 59)],
      ['R5 noveltyDays 29', r => (r.R5.noveltyDays = 29)],
      ['R5 minNewRecipients 0', r => (r.R5.minNewRecipients = 0)],
      ['R6 percent 0', r => (r.R6.minBalancePercent = 0)],
      ['R6 percent 101', r => (r.R6.minBalancePercent = 101)],
      ['R6 percent fraction', r => (r.R6.minBalancePercent = 50.5)],
      ['R6 minBalance number', r => (r.R6.minBalance = 1_000_000)],
      ['R6 minBalance zero', r => (r.R6.minBalance = '0')],
    ];
    for (const [name, mutate] of bad) {
      const raw = clone();
      mutate(raw.rules);
      let thrown: unknown;
      try {
        parseRuleSet(9, raw);
      } catch (error) {
        thrown = error;
      }
      expect([name, thrown instanceof InvalidRuleSetError]).toEqual([name, true]);
    }
  });

  it('BL-208 a disabled rule is still checked: switching it off cannot hide a broken value', () => {
    const raw = clone();
    raw.rules.R3.enabled = false;
    raw.rules.R3.minAmountExclusive = 10_000_000 as unknown as string;
    expect(() => parseRuleSet(9, raw)).toThrow(InvalidRuleSetError);
  });

  it('BL-208 the error names the rule, never the value', () => {
    const raw = clone();
    (raw.rules.R3 as Record<string, unknown>).minAmountExclusive = 123_456_789;
    try {
      parseRuleSet(9, raw);
      throw new Error('expected a throw');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidRuleSetError);
      expect((error as InvalidRuleSetError).field).toBe('rules.R3');
      expect((error as Error).message).not.toContain('123456789');
    }
  });

  it('TC-110-03 the rule weights together stay within the score range', () => {
    const raw = clone();
    for (const id of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'] as const)
      (raw.rules[id] as Record<string, unknown>).weight = 1_000_000_000;
    expect(() => parseRuleSet(8, raw)).toThrow(InvalidRuleSetError);
  });
});

describe('ML M4 parseRuleSet reads the ml block', () => {
  const withMl = (ml: unknown): Record<string, unknown> => ({ ...clone(), ml });
  const shadow = { enabled: true, shadow: true, modelId: 'lgbm-v1-20261202', threshold: 0.0054 };

  it('TC-ML4-30 no ml block, or ml.enabled false, means no model and adds no key', () => {
    const without = clone() as unknown as Record<string, unknown>;
    delete without.ml;
    expect(parseRuleSet(1, without).ml).toBeUndefined();
    const disabled = parseRuleSet(1, withMl({ enabled: false }));
    expect(disabled.ml).toBeUndefined();
    expect(Object.keys(disabled).sort()).toEqual(['rules', 'thresholds', 'version']);
  });

  it('TC-ML4-31 the shadow block gives the model id and the threshold', () => {
    const set = parseRuleSet(3, withMl(shadow));
    expect(set.ml).toEqual({ modelId: 'lgbm-v1-20261202', threshold: 0.0054 });
    expect(Object.keys(set).sort()).toEqual(['ml', 'rules', 'thresholds', 'version']);
    // The rules are read exactly as without a model.
    expect(set.rules).toEqual(parseRuleSet(3, withMl({ enabled: false })).rules);
  });

  it('TC-ML4-32 refuses every block that is not exactly what shadow mode needs, naming the field', () => {
    const cases: [string, unknown, string][] = [
      ['ml is not an object', 'on', 'ml'],
      ['ml is an array', [], 'ml'],
      ['enabled is not a boolean', { enabled: 'yes' }, 'ml.enabled'],
      ['enabled missing', {}, 'ml.enabled'],
      ['disabled with more keys', { enabled: false, modelId: 'lgbm-v1-20261202' }, 'ml'],
      [
        'enabled without shadow',
        { enabled: true, modelId: 'lgbm-v1-20261202', threshold: 0.5 },
        'ml',
      ],
      [
        'ml cannot be live: only delayedMl has that mode',
        { ...shadow, shadow: false },
        'ml.shadow',
      ],
      ['shadow is a string', { ...shadow, shadow: 'true' }, 'ml.shadow'],
      ['extra key', { ...shadow, extra: 1 }, 'ml'],
      ['modelId is a path', { ...shadow, modelId: '../models/x' }, 'ml.modelId'],
      ['modelId too short', { ...shadow, modelId: 'ab' }, 'ml.modelId'],
      ['modelId uppercase', { ...shadow, modelId: 'LGBM-V1' }, 'ml.modelId'],
      ['modelId not a string', { ...shadow, modelId: 7 }, 'ml.modelId'],
      ['threshold 0', { ...shadow, threshold: 0 }, 'ml.threshold'],
      ['threshold 1', { ...shadow, threshold: 1 }, 'ml.threshold'],
      ['threshold negative', { ...shadow, threshold: -0.1 }, 'ml.threshold'],
      ['threshold NaN', { ...shadow, threshold: Number.NaN }, 'ml.threshold'],
      ['threshold as text', { ...shadow, threshold: '0.5' }, 'ml.threshold'],
    ];
    for (const [name, ml, field] of cases) {
      let caught: unknown;
      try {
        parseRuleSet(3, withMl(ml));
      } catch (error) {
        caught = error;
      }
      expect([name, caught instanceof InvalidRuleSetError]).toEqual([name, true]);
      expect([name, (caught as InvalidRuleSetError).field]).toEqual([name, field]);
    }
  });
});

describe('ML M7 parseRuleSet reads the delayedMl block, shadow or live', () => {
  const delayed = { enabled: true, shadow: true, modelId: 'lgbm-v2-20261203', threshold: 0.105 };
  const withDelayed = (block: unknown): unknown => ({ ...clone(), delayedMl: block });

  it('TC-M7-70 shadow true is not live, shadow false is live, and a disabled block is no model', () => {
    expect(parseRuleSet(4, withDelayed(delayed)).delayedMl).toEqual({
      modelId: 'lgbm-v2-20261203',
      threshold: 0.105,
      live: false,
    });
    expect(parseRuleSet(5, withDelayed({ ...delayed, shadow: false })).delayedMl).toEqual({
      modelId: 'lgbm-v2-20261203',
      threshold: 0.105,
      live: true,
    });
    expect(parseRuleSet(5, withDelayed({ enabled: false })).delayedMl).toBeUndefined();
  });

  it('TC-M7-71 refuses a delayedMl block whose shadow is not a boolean or whose other fields are wrong, naming the field', () => {
    const cases: [unknown, string][] = [
      [{ ...delayed, shadow: 'false' }, 'delayedMl.shadow'],
      [{ ...delayed, shadow: undefined }, 'delayedMl'],
      [{ ...delayed, threshold: 1 }, 'delayedMl.threshold'],
      [{ ...delayed, modelId: '../x' }, 'delayedMl.modelId'],
      [{ ...delayed, extra: 1 }, 'delayedMl'],
    ];
    for (const [block, field] of cases) {
      expect(() => parseRuleSet(5, withDelayed(block))).toThrow(field);
    }
  });
});

describe('ML M9 parseRuleSet reads the model block of three marks (version 6)', () => {
  const marks = () => [
    { hours: 0, threshold: 0.0016464291365832246, role: 'ADVISORY' },
    { hours: 24, threshold: 0.014607583145735136, role: 'FLAG' },
    { hours: 168, threshold: 0.014607583145735136, role: 'FLAG' },
  ];
  const model = () => ({ enabled: true, modelId: 'lgbm-v3-20261204', marks: marks() });
  const withModel = (block: unknown): unknown => {
    const { ml: _ml, ...base } = clone();
    return { ...base, model: block };
  };

  it('TC-M9-20 reads one model with the threshold and the role of each mark', () => {
    const set = parseRuleSet(6, withModel(model()));
    expect(set.model).toEqual({ modelId: 'lgbm-v3-20261204', marks: marks() });
    expect(set.ml).toBeUndefined();
    expect(set.delayedMl).toBeUndefined();
  });

  it('TC-M9-21 a disabled or absent block is no model, and adds no key', () => {
    expect(parseRuleSet(6, withModel({ enabled: false })).model).toBeUndefined();
    expect('model' in parseRuleSet(6, withModel({ enabled: false }))).toBe(false);
    expect(parseRuleSet(5, clone()).model).toBeUndefined();
  });

  it('TC-M9-22 refuses anything but the marks 0, 24, 168 in order, t = 0 advisory, the others flagging', () => {
    const edit = (change: (m: ReturnType<typeof marks>) => unknown, field: string) => {
      const list = marks();
      const replaced = change(list);
      expect(() => parseRuleSet(6, withModel({ ...model(), marks: replaced ?? list }))).toThrow(
        field,
      );
    };
    edit(m => m.slice(0, 2), 'model.marks');
    edit(m => [...m, m[2]], 'model.marks');
    edit(m => [m[1], m[0], m[2]], 'model.marks[0].hours');
    edit(m => [{ ...m[0], hours: 1 }, m[1], m[2]], 'model.marks[0].hours');
    // The t = 0 mark must not be able to open flags, and the later two must be able to.
    edit(m => [{ ...m[0], role: 'FLAG' }, m[1], m[2]], 'model.marks[0].role');
    edit(m => [m[0], { ...m[1], role: 'ADVISORY' }, m[2]], 'model.marks[1].role');
    edit(m => [m[0], m[1], { ...m[2], threshold: 1 }], 'model.marks[2].threshold');
    edit(m => [m[0], m[1], { ...m[2], threshold: 0 }], 'model.marks[2].threshold');
    edit(m => [m[0], m[1], { ...m[2], threshold: '0.1' }], 'model.marks[2].threshold');
    edit(m => [m[0], m[1], { ...m[2], extra: 1 }], 'model.marks[2]');
    edit(() => 'marks', 'model.marks');
  });

  it('TC-M9-23 refuses a bad model block, naming the field', () => {
    const cases: [unknown, string][] = [
      [{ ...model(), modelId: '../x' }, 'model.modelId'],
      [{ ...model(), extra: 1 }, 'model'],
      [{ ...model(), enabled: 'yes' }, 'model.enabled'],
      [{ enabled: false, modelId: 'lgbm-v3-20261204' }, 'model'],
      ['model', 'model'],
    ];
    for (const [block, field] of cases) {
      expect(() => parseRuleSet(6, withModel(block))).toThrow(field);
    }
  });

  it('TC-M9-24 the model block replaces ml and delayedMl: both together is refused', () => {
    expect(() =>
      parseRuleSet(6, {
        ...clone(),
        ml: { enabled: true, shadow: true, modelId: 'lgbm-v1-20261202', threshold: 0.005 },
        model: model(),
      }),
    ).toThrow('model');
    expect(() =>
      parseRuleSet(6, {
        ...clone(),
        delayedMl: { enabled: true, shadow: true, modelId: 'lgbm-v2-20261203', threshold: 0.1 },
        model: model(),
      }),
    ).toThrow('model');
  });
});

describe('ML M10 parseRuleSet reads the one-score rule set (version 7)', () => {
  const T = 0.0031014794324192227;
  const H = 0.9999798270803327;
  const offRule = (rule: Record<string, unknown>) => ({ ...rule, enabled: false, weight: 0 });
  const v7 = () => {
    const base = clone();
    return {
      mode: 'model_only',
      thresholds: { medium: 50, high: 80 },
      rules: Object.fromEntries(
        Object.entries(base.rules).map(([id, rule]) => [id, offRule(rule)]),
      ),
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
    } as Record<string, unknown> & {
      model: Record<string, unknown>;
      rules: Record<string, unknown>;
    };
  };

  it('TC-M10-20 reads the model as the only scorer: every mark flags, one threshold, a HIGH threshold', () => {
    const set = parseRuleSet(7, v7());
    expect(set.oneScore).toBe(true);
    expect(set.model?.highThreshold).toBe(H);
    expect(set.model?.marks.map(mark => mark.role)).toEqual(['FLAG', 'FLAG', 'FLAG']);
    expect(set.thresholds).toEqual({ medium: 50, high: 80 });
    expect(Object.values(set.rules).every(rule => !rule.enabled && rule.weight === 0)).toBe(true);
  });

  it('TC-M10-21 versions 1 to 6 still parse as before, and are not one-score', () => {
    expect(parseRuleSet(1, clone()).oneScore).toBeUndefined();
    const v6 = {
      ...clone(),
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
    const { ml: _ml, ...v6Config } = v6;
    const set = parseRuleSet(6, v6Config);
    expect(set.oneScore).toBeUndefined();
    expect(set.model?.highThreshold).toBeUndefined();
  });

  it('TC-M10-22 refuses a one-score version that keeps a rule on, or weighs one, or moves the cuts', () => {
    const on = v7();
    (on.rules.R1 as Record<string, unknown>).enabled = true;
    expect(() => parseRuleSet(7, on)).toThrow('rules.R1');
    const weighed = v7();
    (weighed.rules.R3 as Record<string, unknown>).weight = 5;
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
    expect(() => parseRuleSet(7, { ...v7(), ml: { enabled: false } })).toThrow('model');
    const noModel = v7();
    noModel.model = { enabled: false };
    expect(() => parseRuleSet(7, noModel)).toThrow('model');
  });

  it('TC-M10-24 a version with highThreshold but without mode model_only is refused (version 6 has none)', () => {
    const v6 = { ...clone(), model: { ...v7().model, marks: v7().model.marks } };
    const { ml: _ml, ...config } = v6;
    expect(() => parseRuleSet(6, config)).toThrow();
  });
});
