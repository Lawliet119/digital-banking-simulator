import { MlModelRegistry } from './ml-model-registry';
import { ML_FEATURE_NAMES, type MlFeatures } from './ml-features';
import { MlShadowError, scoreMlShadow } from './ml-shadow';
import type { TransferEvent } from '../features/feature-provider';

const REAL = 'lgbm-v1-20261202';
const models = MlModelRegistry.load();
const event = { transferId: 'transfer-1', type: 'TRANSFER' } as unknown as TransferEvent;

const features = (overrides: Partial<Record<(typeof ML_FEATURE_NAMES)[number], number>> = {}) =>
  Object.fromEntries(ML_FEATURE_NAMES.map(name => [name, overrides[name] ?? 0])) as MlFeatures;

/** A row the golden file marks as strongly suspicious and one it marks as ordinary. */
const SUSPICIOUS = features({
  amount_received: 20_000_000,
  amount_log: Math.log(20_000_000),
  time_delta_seconds: 4,
  velocity_count_1m: 3,
  velocity_count_1h: 6,
  velocity_sum_amount_1h: 90_000_000,
  velocity_spike_ratio: 0.22,
  unique_recipients_1h: 5,
  unique_recipients_24h: 6,
  is_first_time_interaction: 1,
  in_out_ratio: 0,
});

describe('scoreMlShadow (ML M4): what the model says about one transfer, and nothing else', () => {
  it('TC-ML4-60 returns the probability, the flag at the rule-set threshold, three features, the inputs and the time', async () => {
    const extractMl = jest.fn().mockResolvedValue(SUSPICIOUS);
    let clock = 100;
    const result = await scoreMlShadow({ models, extractMl, now: () => (clock += 0.25) }, event, {
      modelId: REAL,
      threshold: 0.5,
    });
    expect(extractMl).toHaveBeenCalledWith(event);
    expect(result.modelId).toBe(REAL);
    expect(result.probability).toBeGreaterThan(0);
    expect(result.probability).toBeLessThan(1);
    expect(result.wouldFlag).toBe(result.probability >= 0.5);
    expect(result.threshold).toBe(0.5);
    expect(result.topFeatures).toHaveLength(3);
    expect(result.features).toBe(SUSPICIOUS);
    expect(result.inferenceMs).toBe(0.25); // only the model is timed, not the feature read
  });

  it('TC-ML4-61 the flag uses the threshold of the rule set, not the one in the model file', async () => {
    const extractMl = jest.fn().mockResolvedValue(SUSPICIOUS);
    const first = await scoreMlShadow({ models, extractMl }, event, {
      modelId: REAL,
      threshold: 0.0001,
    });
    const probability = first.probability;
    const same = await scoreMlShadow({ models, extractMl }, event, {
      modelId: REAL,
      threshold: probability,
    });
    expect(same.wouldFlag).toBe(true); // at or above
    const above = await scoreMlShadow({ models, extractMl }, event, {
      modelId: REAL,
      threshold: Math.min(0.999999, probability + 1e-9),
    });
    expect(above.wouldFlag).toBe(false); // a hair above the probability
  });

  it('TC-ML4-62 a model this build does not have is "model_missing" and the features are not even read', async () => {
    const extractMl = jest.fn();
    await expect(
      scoreMlShadow({ models, extractMl }, event, { modelId: 'lgbm-v9-19990101', threshold: 0.5 }),
    ).rejects.toMatchObject({ name: 'MlShadowError', failure: 'model_missing' });
    expect(extractMl).not.toHaveBeenCalled();
  });

  it('TC-ML4-63 a failure to read the features is "failed" and keeps the cause', async () => {
    const cause = new Error('connection lost');
    await expect(
      scoreMlShadow({ models, extractMl: jest.fn().mockRejectedValue(cause) }, event, {
        modelId: REAL,
        threshold: 0.5,
      }),
    ).rejects.toMatchObject({ failure: 'failed', cause });
  });

  it('TC-ML4-64 a feature that is not a finite number is "failed", never a score', async () => {
    const broken = { ...SUSPICIOUS, in_out_ratio: Number.NaN } as MlFeatures;
    await expect(
      scoreMlShadow({ models, extractMl: jest.fn().mockResolvedValue(broken) }, event, {
        modelId: REAL,
        threshold: 0.5,
      }),
    ).rejects.toBeInstanceOf(MlShadowError);
  });

  it('TC-ML4-65 the model reads the features in ML_FEATURE_NAMES order, whatever the object order', async () => {
    const reversed = Object.fromEntries(
      [...ML_FEATURE_NAMES].reverse().map(name => [name, SUSPICIOUS[name]]),
    ) as MlFeatures;
    const a = await scoreMlShadow(
      { models, extractMl: jest.fn().mockResolvedValue(SUSPICIOUS) },
      event,
      {
        modelId: REAL,
        threshold: 0.5,
      },
    );
    const b = await scoreMlShadow(
      { models, extractMl: jest.fn().mockResolvedValue(reversed) },
      event,
      {
        modelId: REAL,
        threshold: 0.5,
      },
    );
    expect(b.probability).toBe(a.probability);
    expect(b.topFeatures).toEqual(a.topFeatures);
  });
});
