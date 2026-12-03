import { parseGraphLoadArgs } from './graph-load';

describe('graph-load CLI argument parser (G1)', () => {
  it('enforces mutually exclusive modes and sets appropriate clear defaults', () => {
    expect(parseGraphLoadArgs(['--reload', '--batch-size', '500'])).toMatchObject({
      mode: 'reload',
      batchSize: 500,
      clear: true,
    });
    expect(parseGraphLoadArgs(['--csv', 'edges.csv'])).toMatchObject({
      mode: 'csv',
      clear: false,
    });
    expect(parseGraphLoadArgs(['--csv', 'edges.csv', '--clear'])).toMatchObject({
      mode: 'csv',
      clear: true,
    });
    expect(parseGraphLoadArgs(['--reload', '--no-clear'])).toMatchObject({
      mode: 'reload',
      clear: false,
    });
    expect(() => parseGraphLoadArgs(['--csv', 'a.csv', '--reload'])).toThrow(/not both/);
    expect(() => parseGraphLoadArgs([])).toThrow(/Missing required mode/);
    expect(() => parseGraphLoadArgs(['--reload', '--batch-size', '0'])).toThrow(/Invalid/);
  });
});
