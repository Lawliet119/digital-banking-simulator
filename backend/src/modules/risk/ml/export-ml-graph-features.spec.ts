import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FEATURES_HEADER } from '../graph/graph-batch';
import {
  ML_V2_OUTPUT_HEADERS,
  ML_V4_OUTPUT_HEADERS,
  ML_V5_OUTPUT_HEADERS,
  exportMlGraphFeaturesFile,
} from './export-ml-graph-features';
import {
  ML_RULE_FEATURE_NAMES,
  ML_V2_FEATURE_NAMES,
  ML_V2_FEATURE_VERSION,
  ML_V4_FEATURE_VERSION,
  ML_V5_EXTRA_FEATURE_NAMES,
  ML_V5_FEATURE_VERSION,
} from './ml-features';

const V4_CONFIG = JSON.parse(
  readFileSync(join(__dirname, '../evaluation/configs/v4.json'), 'utf8'),
) as unknown;

const HEADER =
  'tx_id,occurred_at,from_account,to_account,from_customer,to_customer,amount,from_balance_before,from_account_created_at,to_account_created_at,is_fraud,scenario';

const T1 = '00000000-0000-4000-8000-000000000001';
const T2 = '00000000-0000-4000-8000-000000000002';
const T3 = '00000000-0000-4000-8000-000000000003';
const T4_LATE = '00000000-0000-4000-8000-000000000004';

const ACC_A = '10000000-0000-4000-8000-000000000001';
const ACC_B = '10000000-0000-4000-8000-000000000002';
const ACC_C = '10000000-0000-4000-8000-000000000003';
const ACC_D = '10000000-0000-4000-8000-000000000004';
const CUST_A = '20000000-0000-4000-8000-000000000001';
const CUST_B = '20000000-0000-4000-8000-000000000002';
const CUST_C = '20000000-0000-4000-8000-000000000003';
const CUST_D = '20000000-0000-4000-8000-000000000004';

const CYCLE_ROWS = [
  `${T1},2026-01-01T00:00:00.000Z,${ACC_A},${ACC_B},${CUST_A},${CUST_B},1000000,5000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,1,LAYERING_CYCLE`,
  `${T2},2026-01-01T02:00:00.000Z,${ACC_B},${ACC_C},${CUST_B},${CUST_C},990000,5000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,1,LAYERING_CYCLE`,
  `${T3},2026-01-01T05:00:00.000Z,${ACC_C},${ACC_A},${CUST_C},${CUST_A},985000,5000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,1,LAYERING_CYCLE`,
];

// Occurs 30 hours after T1 (> 24h mark of T1): must NEVER leak into T1's 24h features!
const LATE_ROW = `${T4_LATE},2026-01-02T06:00:00.000Z,${ACC_B},${ACC_D},${CUST_B},${CUST_D},995000,5000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,0,NORMAL`;

function parseExported(csv: string): Record<string, string>[] {
  const lines = csv.trim().split('\n');
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    const cells = line.split(',');
    return Object.fromEntries(header.map((col, idx) => [col, cells[idx]]));
  });
}

describe('exportMlGraphFeaturesFile (ML M7, 20 features)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'dbs-m7-export-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('TC-M7-20 exports 20 features at mark 24h vs mark 0 with exact meta contract', async () => {
    const inputPath = join(dir, 'tune.csv');
    const out24 = join(dir, 'out-24h.csv');
    const out0 = join(dir, 'out-0h.csv');
    writeFileSync(inputPath, [HEADER, ...CYCLE_ROWS].join('\n') + '\n', 'utf8');

    const meta24 = await exportMlGraphFeaturesFile({
      inputPath,
      outputPath: out24,
      ruleConfig: V4_CONFIG,
      ruleConfigVersion: 2,
      asOfHours: 24,
    });
    expect(meta24.featureVersion).toBe(ML_V2_FEATURE_VERSION);
    expect(meta24.featureNames).toEqual(ML_V2_FEATURE_NAMES);
    expect(meta24.asOfHours).toBe(24);
    expect(meta24.rows).toBe(3);

    const text24 = readFileSync(out24, 'utf8');
    expect(text24.split('\n')[0]).toBe(ML_V2_OUTPUT_HEADERS.join(','));
    const rows24 = parseExported(text24);
    expect(rows24[0]).toMatchObject({
      tx_id: T1,
      cycle_length: '3',
      parallel_mule_count: '0',
      dwell_time_min: '120',
      forwarded_amount_match: '1',
      receiver_onward_reach_7d: '2',
      is_laundering: '1',
    });

    // Mark 0 (as_of = t): future cycle edges are NOT visible, so graph columns are missing defaults.
    await exportMlGraphFeaturesFile({
      inputPath,
      outputPath: out0,
      ruleConfig: V4_CONFIG,
      ruleConfigVersion: 2,
      asOfHours: 0,
    });
    const rows0 = parseExported(readFileSync(out0, 'utf8'));
    expect(rows0[0]).toMatchObject({
      tx_id: T1,
      cycle_length: '0',
      parallel_mule_count: '0',
      dwell_time_min: '-1',
      forwarded_amount_match: '0',
      receiver_onward_reach_7d: '0',
    });
  });

  it('TC-M7-21 zero future leakage: edges after t + 24h never alter t1 features', async () => {
    const baseIn = join(dir, 'base.csv');
    const withLateIn = join(dir, 'with-late.csv');
    const baseOut = join(dir, 'base-out.csv');
    const lateOut = join(dir, 'late-out.csv');

    writeFileSync(baseIn, [HEADER, ...CYCLE_ROWS].join('\n') + '\n', 'utf8');
    writeFileSync(withLateIn, [HEADER, ...CYCLE_ROWS, LATE_ROW].join('\n') + '\n', 'utf8');

    await exportMlGraphFeaturesFile({
      inputPath: baseIn,
      outputPath: baseOut,
      ruleConfig: V4_CONFIG,
      ruleConfigVersion: 2,
      asOfHours: 24,
    });
    await exportMlGraphFeaturesFile({
      inputPath: withLateIn,
      outputPath: lateOut,
      ruleConfig: V4_CONFIG,
      ruleConfigVersion: 2,
      asOfHours: 24,
    });

    const baseFirstLine = readFileSync(baseOut, 'utf8').trim().split('\n')[1];
    const lateFirstLine = readFileSync(lateOut, 'utf8').trim().split('\n')[1];
    expect(lateFirstLine).toBe(baseFirstLine);
  });

  it('TC-M7-22 joins precomputed Neo4j graph features byte-identically and refuses missing rows', async () => {
    const inputPath = join(dir, 'tune.csv');
    const graphPath = join(dir, 'graph-features.csv');
    const outDirect = join(dir, 'direct.csv');
    const outJoined = join(dir, 'joined.csv');

    writeFileSync(inputPath, [HEADER, ...CYCLE_ROWS].join('\n') + '\n', 'utf8');

    const t1AsOf = Date.parse('2026-01-01T00:00:00.000Z') + 24 * 3_600_000;
    const t2AsOf = Date.parse('2026-01-01T02:00:00.000Z') + 24 * 3_600_000;
    const t3AsOf = Date.parse('2026-01-01T05:00:00.000Z') + 24 * 3_600_000;
    writeFileSync(
      graphPath,
      [
        FEATURES_HEADER,
        `${T1},${t1AsOf},1,3,0,120,1,2`,
        `${T2},${t2AsOf},1,0,0,180,1,1`,
        `${T3},${t3AsOf},1,0,0,-1,0,0`,
      ].join('\n') + '\n',
      'utf8',
    );

    await exportMlGraphFeaturesFile({
      inputPath,
      outputPath: outDirect,
      ruleConfig: V4_CONFIG,
      ruleConfigVersion: 2,
      asOfHours: 24,
    });
    const metaJoined = await exportMlGraphFeaturesFile({
      inputPath,
      outputPath: outJoined,
      ruleConfig: V4_CONFIG,
      ruleConfigVersion: 2,
      asOfHours: 24,
      graphFeaturesPath: graphPath,
    });

    expect(metaJoined.graphFeaturesSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(outJoined, 'utf8')).toBe(readFileSync(outDirect, 'utf8'));

    // Refuses a graph-features CSV missing a required (transfer_id, as_of_ms) pair.
    const incompletePath = join(dir, 'incomplete.csv');
    writeFileSync(
      incompletePath,
      [FEATURES_HEADER, `${T1},${t1AsOf},1,3,0,120,1,2`].join('\n') + '\n',
    );
    await expect(
      exportMlGraphFeaturesFile({
        inputPath,
        outputPath: join(dir, 'fail.csv'),
        ruleConfig: V4_CONFIG,
        ruleConfigVersion: 2,
        asOfHours: 24,
        graphFeaturesPath: incompletePath,
      }),
    ).rejects.toThrow(/Missing graph features/);
  });

  it('TC-M10-01 ruleColumns adds the six raw rule columns (featureVersion 4), the same at every mark', async () => {
    const inputPath = join(dir, 'tune.csv');
    writeFileSync(inputPath, [HEADER, ...CYCLE_ROWS].join('\n') + '\n', 'utf8');
    const options = { inputPath, ruleConfig: V4_CONFIG, ruleConfigVersion: 2, ruleColumns: true };
    const meta0 = await exportMlGraphFeaturesFile({
      ...options,
      outputPath: join(dir, 'r0.csv'),
      asOfHours: 0,
    });
    const meta24 = await exportMlGraphFeaturesFile({
      ...options,
      outputPath: join(dir, 'r24.csv'),
      asOfHours: 24,
    });
    expect(meta24.featureVersion).toBe(ML_V4_FEATURE_VERSION);
    expect(meta24.featureNames).toEqual([...ML_V2_FEATURE_NAMES, ...ML_RULE_FEATURE_NAMES]);
    expect(meta0.rows).toBe(3);
    const text24 = readFileSync(join(dir, 'r24.csv'), 'utf8');
    expect(text24.split('\n')[0]).toBe(ML_V4_OUTPUT_HEADERS.join(','));
    const rows0 = parseExported(readFileSync(join(dir, 'r0.csv'), 'utf8'));
    const rows24 = parseExported(text24);
    for (const name of ML_RULE_FEATURE_NAMES) {
      expect(rows24.map(row => row[name])).toEqual(rows0.map(row => row[name]));
    }
    // First transfer: no 30-day history (NaN), no reverse transfer (NaN), account 1 year old, 20% of balance.
    expect(rows24[0]).toMatchObject({
      tx_count_10m: '1',
      new_recipients_1h: '1',
      amount_to_median_30d: 'NaN',
      amount_to_balance: '0.2',
      seconds_since_reverse: 'NaN',
    });
    expect(Number(rows24[0].account_age_hours)).toBeCloseTo(8760, 5);
  });

  it('TC-M10-02 reciprocalColumn adds reciprocal_transfers_30d (featureVersion 5); the 27 earlier columns are unchanged', async () => {
    const inputPath = join(dir, 'tune.csv');
    const back = `${T4_LATE},2026-01-01T03:00:00.000Z,${ACC_B},${ACC_A},${CUST_B},${CUST_A},400000,5000000,2025-01-01T00:00:00.000Z,2025-01-01T00:00:00.000Z,0,NORMAL`;
    writeFileSync(inputPath, [HEADER, ...CYCLE_ROWS, back].join('\n') + '\n', 'utf8');
    const options = { inputPath, ruleConfig: V4_CONFIG, ruleConfigVersion: 2, ruleColumns: true };
    const meta4 = await exportMlGraphFeaturesFile({
      ...options,
      outputPath: join(dir, 'v4.csv'),
      asOfHours: 24,
    });
    const meta5 = await exportMlGraphFeaturesFile({
      ...options,
      reciprocalColumn: true,
      outputPath: join(dir, 'v5.csv'),
      asOfHours: 24,
    });
    expect(meta4.featureVersion).toBe(ML_V4_FEATURE_VERSION);
    expect(meta5.featureVersion).toBe(ML_V5_FEATURE_VERSION);
    expect(meta5.featureNames).toEqual([...meta4.featureNames, ...ML_V5_EXTRA_FEATURE_NAMES]);
    const text5 = readFileSync(join(dir, 'v5.csv'), 'utf8');
    expect(text5.split('\n')[0]).toBe(ML_V5_OUTPUT_HEADERS.join(','));
    const rows4 = parseExported(readFileSync(join(dir, 'v4.csv'), 'utf8'));
    const rows5 = parseExported(text5);
    for (const name of meta4.featureNames) {
      expect(rows5.map(row => row[name])).toEqual(rows4.map(row => row[name]));
    }
    // Nothing was sent back before the first A->B; B->A at 03:00 finds the A->B of 00:00, so exactly 1.
    const byId = Object.fromEntries(rows5.map(row => [row.tx_id, row.reciprocal_transfers_30d]));
    expect(byId[T1]).toBe('0');
    expect(byId[T4_LATE]).toBe('1');
  });
});
