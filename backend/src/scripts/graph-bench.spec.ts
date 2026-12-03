import { parseGraphBenchArgs } from './graph-bench';

describe('graph-bench CLI argument parser (G3)', () => {
  it('parses required --edges and optional --samples, --batch-size, --alerts', () => {
    expect(
      parseGraphBenchArgs([
        '--edges',
        'edges.csv',
        '--samples',
        '500',
        '--batch-size',
        '100',
        '--alerts',
      ]),
    ).toMatchObject({ samples: 500, batchSize: 100, runAlerts: true });
    expect(() => parseGraphBenchArgs([])).toThrow(/--edges/);
    expect(() => parseGraphBenchArgs(['--edges', 'e.csv', '--samples', '0'])).toThrow(/--samples/);
  });
});
