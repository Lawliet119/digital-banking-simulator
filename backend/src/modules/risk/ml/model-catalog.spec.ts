import { loadMlModelCatalog } from './model-catalog';

describe('loadMlModelCatalog (ML M5 admin screen)', () => {
  it('loads the shipped lgbm-v1-20261202 model with its validation and NO_GO holdout metrics', () => {
    const catalog = loadMlModelCatalog();
    const v1 = catalog.find(item => item.modelId === 'lgbm-v1-20261202');
    expect(v1).toBeDefined();
    expect(v1).toMatchObject({
      modelId: 'lgbm-v1-20261202',
      featureVersion: 1,
      featureCount: 15,
      treeCount: 178,
      createdOn: '2026-12-02',
    });
    expect(v1!.sizeBytes).toBeGreaterThan(100_000);
    expect(v1!.validation?.prAuc).toBeCloseTo(0.993979, 4);
    expect(v1!.holdout?.decision).toBe('NO_GO');
    expect(v1!.holdout?.flagsPer1000).toBeCloseTo(21.3855, 3);

    const v2 = catalog.find(item => item.modelId === 'lgbm-v2-20261203');
    expect(v2).toBeDefined();
    expect(v2).toMatchObject({
      modelId: 'lgbm-v2-20261203',
      featureVersion: 2,
      featureCount: 20,
      createdOn: '2026-12-03',
    });
    expect(v2!.sizeBytes).toBeGreaterThan(100_000);
    expect(v2!.sizeBytes).toBeLessThan(2_000_000);
    expect(v2!.validation?.prAuc).toBeCloseTo(0.995459, 4);
    expect(v2!.holdout?.decision).toBe('ACCEPTED');
  });

  it('loads the three-mark model lgbm-v3-20261204 (ML M9) with 21 features and an ACCEPTED holdout', () => {
    const v3 = loadMlModelCatalog().find(item => item.modelId === 'lgbm-v3-20261204');
    expect(v3).toMatchObject({
      featureVersion: 3,
      featureCount: 21,
      treeCount: 202,
      createdOn: '2026-12-04',
    });
    expect(v3!.defaultThreshold).toBe(0.014607583145735136);
    expect(v3!.sizeBytes).toBeGreaterThan(3_000_000);
    expect(v3!.holdout?.decision).toBe('ACCEPTED');
    expect(v3!.holdout?.flagsPer1000).toBeCloseTo(15.1398, 3);
  });
});
