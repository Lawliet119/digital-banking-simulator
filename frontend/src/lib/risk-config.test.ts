import { describe, expect, it } from 'vitest';
import { editableConfig, parseConfig, readModel, readThresholds } from './risk-config';

const CONFIG = {
  mode: 'model_only',
  thresholds: { medium: 50, high: 80 },
  rules: { R1: { enabled: false, weight: 0 } },
  model: {
    enabled: true,
    modelId: 'lgbm-v5-20261205-s20261206',
    highThreshold: 0.99998,
    marks: [
      { hours: 0, threshold: 0.0031, role: 'FLAG' },
      { hours: 24, threshold: 0.0031, role: 'FLAG' },
      { hours: 168, threshold: 0.0031, role: 'FLAG' },
    ],
  },
};

describe('risk configuration view', () => {
  it('reads the thresholds only when both are numbers', () => {
    expect(readThresholds(CONFIG)).toEqual({ medium: 50, high: 80 });
    expect(readThresholds({ thresholds: { medium: 50 } })).toBeUndefined();
  });

  it('reads the model block and its three marks', () => {
    expect(readModel(CONFIG)).toEqual({
      modelId: 'lgbm-v5-20261205-s20261206',
      highThreshold: 0.99998,
      marks: [
        { hours: 0, threshold: 0.0031 },
        { hours: 24, threshold: 0.0031 },
        { hours: 168, threshold: 0.0031 },
      ],
    });
    expect(readModel(null)).toBeUndefined();
    expect(readModel({ model: { enabled: false, modelId: 'x', marks: [] } })).toBeUndefined();
  });

  it('accepts only a JSON object as configuration text', () => {
    expect(parseConfig('{"a":1}')).toEqual({ a: 1 });
    expect(parseConfig('[1]')).toBeUndefined();
    expect(parseConfig('{')).toBeUndefined();
  });

  it('leaves the switched-off legacy rules out of a new version and keeps the rest', () => {
    const next = editableConfig(CONFIG);
    expect(next).not.toHaveProperty('rules');
    expect(next).toMatchObject({ mode: 'model_only', model: CONFIG.model });
  });
});
