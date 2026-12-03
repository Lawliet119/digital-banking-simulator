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
  });
});
