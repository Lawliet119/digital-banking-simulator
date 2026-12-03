import { parseGraphFeaturesArgs } from './graph-features';

describe('graph-features CLI argument parser (G2)', () => {
  it('parses required options and validates batch size', () => {
    expect(
      parseGraphFeaturesArgs(['--queries', 'q.csv', '--output', 'f.csv', '--batch-size', '100']),
    ).toMatchObject({ batchSize: 100 });
    expect(() => parseGraphFeaturesArgs(['--output', 'f.csv'])).toThrow(/--queries/);
    expect(() => parseGraphFeaturesArgs(['--queries', 'q.csv'])).toThrow(/--output/);
    expect(() =>
      parseGraphFeaturesArgs(['--queries', 'q.csv', '--output', 'f.csv', '--batch-size', '0']),
    ).toThrow(/Invalid --batch-size/);
  });
});
