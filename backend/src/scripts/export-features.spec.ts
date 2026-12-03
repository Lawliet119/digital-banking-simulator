import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runExportFeatures } from './export-features';

const HEADER =
  'tx_id,occurred_at,from_account,to_account,from_customer,to_customer,amount,from_balance_before,from_account_created_at,to_account_created_at,is_fraud,scenario';
const ROW =
  'tx-1,2026-10-01T10:00:00.000Z,acc-A,acc-B,u-1,u-2,100000,500000,2026-09-01T00:00:00.000Z,2026-09-01T00:00:00.000Z,0,NORMAL';

const GRAPH_EDGES_HEADER = 'transfer_id,from_account,to_account,amount,at_ms';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const graphRow = `00000000-0000-4000-8000-000000000001,2026-01-01T00:00:00.000Z,${A},${B},cust-1,cust-2,250000,9000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,1,LAYERING_CYCLE`;

describe('export-features CLI (DBS-211)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbs211-'));
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('TC-211-05c writes the output file and reports the row count', async () => {
    const input = join(dir, 'in.csv');
    const output = join(dir, 'out.csv');
    writeFileSync(input, [HEADER, ROW].join('\n'));
    await runExportFeatures(['--input', input, '--output', output]);
    const lines = readFileSync(output, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[1].split(',')[0]).toBe('tx-1');
  });

  it.each([
    [['--output', 'x'], /Missing required option: --input/],
    [['--input', 'x'], /Missing required option: --output/],
    [['--input', 'x', '--output', 'y', '--bogus'], /Unknown option '--bogus'/],
    [['--input', 'x', '--output', 'y', '--per-tx-limit', '0'], /Invalid --per-tx-limit/],
    [['--input', 'x', '--output', 'y', '--per-tx-limit', 'abc'], /Invalid --per-tx-limit/],
  ])('TC-211-05d refuses bad arguments %j', async (args, message) => {
    await expect(runExportFeatures(args)).rejects.toThrow(message);
  });

  it('TC-ML2-70 --ml writes the training table and its meta file, scored with the v4 rules by default', async () => {
    const input = join(dir, 'in.csv');
    const output = join(dir, 'features.csv');
    writeFileSync(input, [HEADER, ROW].join('\n'));
    await runExportFeatures(['--input', input, '--output', output, '--ml']);
    const lines = readFileSync(output, 'utf8').trim().split('\n');
    expect(lines[0].split(',').slice(0, 4)).toEqual([
      'tx_id',
      'from_customer',
      'scenario',
      'amount_received',
    ]);
    expect(lines[1].split(',').slice(0, 4)).toEqual(['tx-1', 'u-1', 'NORMAL', '100000']);
    const meta = JSON.parse(readFileSync(`${output}.meta.json`, 'utf8')) as Record<string, unknown>;
    expect(meta).toMatchObject({
      featureVersion: 1,
      rows: 1,
      ruleConfigVersion: 2,
      ruleMediumThreshold: 40,
    });
  });

  it('TC-ML2-71 --rule-config and --rule-config-version choose the rule set the rule columns use', async () => {
    const input = join(dir, 'in.csv');
    const output = join(dir, 'features.csv');
    const config = join(dir, 'rules.json');
    writeFileSync(input, [HEADER, ROW].join('\n'));
    const v1 = JSON.parse(
      readFileSync(join(__dirname, '../modules/risk/evaluation/configs/v4.json'), 'utf8'),
    ) as { thresholds: { medium: number; high: number } };
    v1.thresholds = { medium: 55, high: 90 };
    writeFileSync(config, JSON.stringify(v1));
    await runExportFeatures([
      '--input',
      input,
      '--output',
      output,
      '--ml',
      '--rule-config',
      config,
      '--rule-config-version',
      '7',
    ]);
    expect(JSON.parse(readFileSync(`${output}.meta.json`, 'utf8'))).toMatchObject({
      ruleConfigVersion: 7,
      ruleMediumThreshold: 55,
    });
  });

  it.each([
    [['--input', 'x', '--output', 'y', '--rule-config', 'z'], /only apply with --ml/],
    [['--input', 'x', '--output', 'y', '--rule-config-version', '2'], /only apply with --ml/],
    [['--input', 'x', '--output', 'y', '--ml', '--rule-config'], /Missing value for --rule-config/],
    [
      ['--input', 'x', '--output', 'y', '--ml', '--rule-config-version', '0'],
      /Invalid --rule-config-version/,
    ],
    [
      ['--input', 'x', '--output', 'y', '--ml', '--rule-config-version', 'two'],
      /Invalid --rule-config-version/,
    ],
  ])('TC-ML2-72 refuses bad --ml arguments %j', async (args, message) => {
    await expect(runExportFeatures(args)).rejects.toThrow(message);
  });

  it('TC-ML2-73 --ml with a missing input fails and writes nothing', async () => {
    const output = join(dir, 'features.csv');
    await expect(
      runExportFeatures(['--input', join(dir, 'missing.csv'), '--output', output, '--ml']),
    ).rejects.toThrow(/ENOENT/);
    expect(() => readFileSync(output)).toThrow();
  });

  it('TC-211-05e a missing input file fails and writes nothing', async () => {
    const output = join(dir, 'out.csv');
    await expect(
      runExportFeatures(['--input', join(dir, 'missing.csv'), '--output', output]),
    ).rejects.toThrow(/ENOENT/);
    expect(() => readFileSync(output)).toThrow();
  });

  it('TC-G0-22 the command is `export-features --graph-edges`, and refuses to be mixed with the ML export or its options', async () => {
    const input = join(dir, 'tune.csv');
    const output = join(dir, 'edges.csv');
    writeFileSync(input, [HEADER, graphRow].join('\n'));
    await runExportFeatures(['--input', input, '--output', output, '--graph-edges']);
    expect(readFileSync(output, 'utf8').split('\n')[0]).toBe(GRAPH_EDGES_HEADER);
    await expect(
      runExportFeatures(['--input', input, '--output', output, '--graph-edges', '--ml']),
    ).rejects.toThrow(/choose one/);
    await expect(
      runExportFeatures([
        '--input',
        input,
        '--output',
        output,
        '--graph-edges',
        '--per-tx-limit',
        '5',
      ]),
    ).rejects.toThrow(/only --input and --output/);
  });

  it('TC-G0-23 --rule-config-version accepts a positive integer (it accepted only "1d" and the like before)', async () => {
    const input = join(dir, 'tune.csv');
    writeFileSync(input, [HEADER, graphRow].join('\n'));
    for (const bad of ['0', '-1', '1.5', 'x', '01']) {
      await expect(
        runExportFeatures([
          '--input',
          input,
          '--output',
          join(dir, 'o.csv'),
          '--ml',
          '--rule-config-version',
          bad,
        ]),
      ).rejects.toThrow(/Invalid --rule-config-version/);
    }
  });
});
