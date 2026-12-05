import { loadMlModelCatalog } from './model-catalog';

describe('loadMlModelCatalog (ML M5 admin screen, one score since ML M10)', () => {
  it('TC-M10-29 lists the one model that ships: lgbm-v5 with 28 features and its thresholds', () => {
    const catalog = loadMlModelCatalog();
    expect(catalog.map(item => item.modelId)).toEqual(['lgbm-v5-20261205-s20261206']);
    const v5 = catalog[0];
    expect(v5).toMatchObject({
      featureVersion: 5,
      featureCount: 28,
      treeCount: 211,
      defaultThreshold: 0.0031014794324192227,
    });
    expect(v5.sizeBytes).toBeGreaterThan(100_000);
  });
});
