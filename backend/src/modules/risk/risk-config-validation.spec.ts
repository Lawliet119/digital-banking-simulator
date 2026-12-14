import { BadRequestException } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import type { limitsConfig } from '@config/limits.config';
import type { ApprovalRequestStore } from '@modules/accounts';
import type { DataSource } from 'typeorm';
import type { TransactionService } from '@database/transaction.service';
import type { AuditService } from '@modules/audit';
import { parseRuleSet } from './config/rule-set';
import { RiskConfigHttpService } from './risk-config-http.service';
import { validateRiskConfig } from './risk-config-validation';

/** The one score (ML M10): the only configuration the write boundary accepts. */
const T = 0.0031014794324192227;
const H = 0.9999798270803327;
const config = (): Record<string, unknown> & { model: Record<string, unknown> } => ({
  mode: 'model_only',
  thresholds: { medium: 50, high: 80 },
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
});

describe('BL-188 validateRiskConfig (the write boundary of UC-12), one score', () => {
  it('TC-M10-26 accepts the one-score configuration unchanged, and the worker reads what it accepted', () => {
    const raw = config();
    expect(validateRiskConfig(raw)).toBe(raw);
    expect(parseRuleSet(1, raw).model.modelId).toBe('lgbm-v5-20261205-s20261206');
  });

  it.each([
    ['not an object', null],
    ['an array', []],
    ['a rule-only mode', { ...config(), mode: 'rule_only' }],
    ['no mode', (({ mode: _m, ...rest }) => rest)(config())],
    ['the legacy rules block', { ...config(), rules: {} }],
    ['an ml block', { ...config(), ml: { enabled: false } }],
    ['a delayedMl block', { ...config(), delayedMl: { enabled: false } }],
    ['other cuts', { ...config(), thresholds: { medium: 40, high: 70 } }],
    ['a cut missing', { ...config(), thresholds: { medium: 50 } }],
    ['no model', (({ model: _m, ...rest }) => rest)(config())],
    ['a disabled model', { ...config(), model: { enabled: false } }],
    ['an extra key in the model', { ...config(), model: { ...config().model, extra: 1 } }],
    ['no HIGH threshold', { ...config(), model: { ...config().model, highThreshold: undefined } }],
    [
      'a model this build does not ship',
      { ...config(), model: { ...config().model, modelId: 'lgbm-v9-20300101' } },
    ],
    [
      'a model of an old version',
      { ...config(), model: { ...config().model, modelId: 'lgbm-v1-20261202' } },
    ],
  ])('TC-M10-27 refuses %s', (_name, raw) => {
    expect(() => validateRiskConfig(raw)).toThrow(BadRequestException);
  });

  it('TC-M10-28 refuses what parseRuleSet refuses: marks out of order, a mark that is not FLAG, split thresholds', () => {
    const order = config();
    (order.model.marks as unknown[]).reverse();
    expect(() => validateRiskConfig(order)).toThrow(BadRequestException);
    const advisory = config();
    (advisory.model.marks as Record<string, unknown>[])[0].role = 'ADVISORY';
    expect(() => validateRiskConfig(advisory)).toThrow(BadRequestException);
    const split = config();
    (split.model.marks as Record<string, unknown>[])[1].threshold = 0.5;
    expect(() => validateRiskConfig(split)).toThrow(BadRequestException);
    const high = config();
    high.model.highThreshold = T;
    expect(() => validateRiskConfig(high)).toThrow(BadRequestException);
  });

  it('TC-M10-29 refuses thresholds that are not the ones of the model file, the worker could not score with them', () => {
    const open = config();
    for (const mark of open.model.marks as Record<string, unknown>[]) mark.threshold = T * 1.01;
    expect(() => validateRiskConfig(open)).toThrow(BadRequestException);
    const high = config();
    high.model.highThreshold = 0.999;
    expect(() => validateRiskConfig(high)).toThrow(BadRequestException);
  });
});

describe('BL-188 RiskConfigHttpService.create writes nothing for a refused configuration', () => {
  it('rejects before it opens a transaction', async () => {
    const run = jest.fn();
    const service = new RiskConfigHttpService(
      {} as DataSource,
      { run } as unknown as TransactionService,
      {} as AuditService,
      {} as ApprovalRequestStore,
      { fourEyesRiskConfig: true } as ConfigType<typeof limitsConfig>,
    );
    const bad = config();
    bad.model.highThreshold = 'x';
    await expect(service.create(bad, 'actor', 'corr')).rejects.toThrow(BadRequestException);
    expect(run).not.toHaveBeenCalled();
  });
});
