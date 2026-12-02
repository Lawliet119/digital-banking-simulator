import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateRules } from '../evaluation/evaluate-rules';
import { ML_FEATURE_NAMES, ML_FEATURE_VERSION } from './ml-features';
import { ML_OUTPUT_HEADERS, exportMlFeaturesFile } from './export-ml-features';
import V4 from '../evaluation/configs/v4.json';

const HEADER =
  'tx_id,occurred_at,from_account,to_account,from_customer,to_customer,amount,from_balance_before,from_account_created_at,to_account_created_at,is_fraud,scenario';
const row = (
  id: string,
  at: string,
  from: string,
  to: string,
  amount: number,
  label: 0 | 1,
  scenario: string,
): string =>
  `${id},${at},acc-${from},acc-${to},cust-${from},cust-${to},${amount},900000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,${label},${scenario}`;

/** Account A sends three transfers within ten minutes (rule R1 of v4 fires on the third), then a quiet one. */
const ROWS = [
  row('t1', '2026-03-10T05:00:00.000Z', 'A', 'B', 200_000, 0, 'NORMAL'),
  row('t2', '2026-03-10T05:02:00.000Z', 'A', 'C', 250_000, 0, 'NORMAL'),
  row('t3', '2026-03-10T05:04:00.000Z', 'A', 'D', 300_000, 1, 'VELOCITY_BURST'),
  row('t4', '2026-03-10T07:00:00.000Z', 'B', 'A', 150_000, 0, 'NORMAL'),
  row('t5', '2026-03-10T17:30:00.000Z', 'C', 'D', 90_000, 0, 'NORMAL'), // 00:30 in Vietnam
];

describe('export-features --ml: the training table', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mlexp-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = async (lines: string[]) => {
    const inputPath = join(dir, 'in.csv');
    const outputPath = join(dir, 'features.csv');
    writeFileSync(inputPath, lines.join('\n') + '\n');
    const meta = await exportMlFeaturesFile({
      inputPath,
      outputPath,
      ruleConfig: V4,
      ruleConfigVersion: 2,
    });
    const text = readFileSync(outputPath, 'utf8');
    const [head, ...body] = text.trim().split('\n');
    return { meta, head, body: body.map(l => l.split(',')), text, inputPath, outputPath };
  };

  it('TC-ML2-60 writes the identity columns, the fifteen features in order, the rule columns and the label', async () => {
    const { head, body } = await run([HEADER, ...ROWS]);
    expect(head.split(',')).toEqual([
      'tx_id',
      'from_customer',
      'scenario',
      ...ML_FEATURE_NAMES,
      'rule_v4_score',
      'rule_v4_flag',
      'is_laundering',
    ]);
    expect(head).toBe(ML_OUTPUT_HEADERS.join(','));
    expect(body).toHaveLength(5);
    const third = Object.fromEntries(head.split(',').map((name, i) => [name, body[2][i]]));
    expect(third).toMatchObject({
      tx_id: 't3',
      from_customer: 'cust-A',
      scenario: 'VELOCITY_BURST',
      amount_received: '300000',
      velocity_count_1m: '1',
      velocity_count_1h: '3',
      velocity_sum_amount_1h: '750000',
      time_delta_seconds: '120',
      amount_diff: '50000',
      unique_recipients_1h: '3',
      is_first_time_interaction: '1',
      is_laundering: '1',
    });
  });

  it('TC-ML2-61 no time and no account id leaves the file', async () => {
    const { text } = await run([HEADER, ...ROWS]);
    expect(text).not.toMatch(/acc-/);
    expect(text).not.toMatch(/2026-03-10T/);
  });

  it('TC-ML2-62 the rule columns are the six rules under rule set v4, flagged at the medium threshold', async () => {
    const { head, body } = await run([HEADER, ...ROWS]);
    const column = (name: string): string[] => body.map(r => r[head.split(',').indexOf(name)]);
    // v4: R1 weight 40, maxTransfers 2: the third transfer in ten minutes reaches MEDIUM alone.
    expect(column('rule_v4_score')[2]).toBe('40');
    expect(column('rule_v4_flag')).toEqual(['0', '0', '1', '0', '0']);
  });

  it('TC-ML2-63 the number of flagged rows equals the flags of evaluate-rules on the same file', async () => {
    const { head, body, inputPath } = await run([HEADER, ...ROWS]);
    const flagged = body.filter(r => r[head.split(',').indexOf('rule_v4_flag')] === '1').length;
    const report = await evaluateRules({
      csvText: readFileSync(inputPath, 'utf8'),
      config: V4,
      configVersion: 2,
    });
    expect(flagged).toBe(report.metrics.tp + report.metrics.fp);
    expect(flagged).toBeGreaterThan(0);
  });

  it('TC-ML2-64 the meta file names the version, the columns, the hash of the input and the row count', async () => {
    const { meta, inputPath, outputPath } = await run([HEADER, ...ROWS]);
    expect(meta).toEqual({
      featureVersion: ML_FEATURE_VERSION,
      featureNames: [...ML_FEATURE_NAMES],
      inputSha256: createHash('sha256').update(readFileSync(inputPath)).digest('hex'),
      rows: 5,
      ruleConfigVersion: 2,
      ruleMediumThreshold: 40,
    });
    expect(JSON.parse(readFileSync(`${outputPath}.meta.json`, 'utf8'))).toEqual(meta);
  });

  it('TC-ML2-65 numbers are written in full, so the same value reads back (no rounding)', async () => {
    const { head, body } = await run([HEADER, ...ROWS]);
    const at = (name: string): number => head.split(',').indexOf(name);
    expect(Number(body[0][at('amount_log')])).toBe(Math.log(200_000));
    // B received 200000 from t1 at 05:00 and sends 150000 at 07:00: 200000 / (150000 + 1).
    expect(Number(body[3][at('in_out_ratio')])).toBe(200_000 / 150_001);
    for (const r of body)
      for (let i = 3; i < head.split(',').length; i++)
        expect(Number.isFinite(Number(r[i]))).toBe(true);
  });

  it('TC-ML2-66 the input may have CRLF line ends and blank lines', async () => {
    const inputPath = join(dir, 'crlf.csv');
    const outputPath = join(dir, 'crlf-out.csv');
    writeFileSync(inputPath, [HEADER, '', ...ROWS, ''].join('\r\n'));
    const meta = await exportMlFeaturesFile({
      inputPath,
      outputPath,
      ruleConfig: V4,
      ruleConfigVersion: 2,
    });
    expect(meta.rows).toBe(5);
  });

  it('TC-ML2-67 refuses a bad file: no header column, a bad label, a quoted field, an empty file', async () => {
    await expect(run([HEADER.replace('amount', 'sum'), ROWS[0]])).rejects.toThrow(
      /missing required column/,
    );
    await expect(run([HEADER, ROWS[0].replace(',0,NORMAL', ',2,NORMAL')])).rejects.toThrow(
      /is_fraud must be 0 or 1/,
    );
    await expect(run([HEADER, ROWS[0].replace('t1', '"t1"')])).rejects.toThrow(/quoted fields/);
    await expect(run([''])).rejects.toThrow(/Empty CSV/);
  });

  it('TC-ML2-68 a missing input file fails', async () => {
    await expect(
      exportMlFeaturesFile({
        inputPath: join(dir, 'nope.csv'),
        outputPath: join(dir, 'out.csv'),
        ruleConfig: V4,
        ruleConfigVersion: 2,
      }),
    ).rejects.toThrow(/ENOENT/);
  });

  it('TC-ML2-69 a bad rule config is refused before any output is written', async () => {
    const inputPath = join(dir, 'in.csv');
    writeFileSync(inputPath, [HEADER, ...ROWS].join('\n'));
    await expect(
      exportMlFeaturesFile({
        inputPath,
        outputPath: join(dir, 'out.csv'),
        ruleConfig: { nope: true },
        ruleConfigVersion: 2,
      }),
    ).rejects.toThrow();
    expect(() => readFileSync(join(dir, 'out.csv'))).toThrow();
  });
});
