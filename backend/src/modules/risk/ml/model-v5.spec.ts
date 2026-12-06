import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ML_V5_FEATURE_NAMES } from './ml-features';
import { levelOfScore, toScore, toScoreExact } from './model-score';
import { TreeModel } from './tree-model';

/**
 * The one-score model of ML M10 (`featureVersion: 5`, 28 columns): the walker must give what LightGBM
 * gave, to 1e-12, with NaN in the columns that accept it, and the 0-100 score must be the one that
 * was measured in Python (`marks_common_v5.to_score`).
 */
const MODEL_ID = 'lgbm-v5-20261205-s20261206';
const dir = __dirname;
const dump = JSON.parse(readFileSync(join(dir, 'models', `${MODEL_ID}.json`), 'utf8')) as Record<
  string,
  unknown
>;

interface GoldenRow {
  readonly x: number[];
  readonly probability: number;
  readonly raw: number;
  readonly score: number;
}

const golden: GoldenRow[] = (() => {
  const lines = readFileSync(join(dir, 'testdata', `${MODEL_ID}.golden.csv`), 'utf8')
    .trim()
    .split('\n');
  return lines.slice(1).map(line => {
    const cells = line.split(',').map(cell => (cell === 'nan' ? Number.NaN : Number(cell)));
    return {
      x: cells.slice(0, ML_V5_FEATURE_NAMES.length),
      probability: cells[ML_V5_FEATURE_NAMES.length],
      raw: cells[ML_V5_FEATURE_NAMES.length + 1],
      score: cells[ML_V5_FEATURE_NAMES.length + 2],
    };
  });
})();

describe('lgbm-v5 one-score model (ML M10)', () => {
  const model = TreeModel.fromDump(dump);
  const map = { open: model.meta.threshold, high: model.meta.highThreshold as number };

  it('TC-M10-10 has 28 features and one threshold at every mark', () => {
    expect(model.meta.featureVersion).toBe(5);
    expect(model.meta.featureNames).toEqual(ML_V5_FEATURE_NAMES);
    expect(model.meta.marks?.map(mark => mark.hours)).toEqual([0, 24, 168]);
    expect(new Set(model.meta.marks?.map(mark => mark.threshold)).size).toBe(1);
    expect(model.treeCount).toBe(211);
  });

  it('TC-M10-11 equals the probability and raw score LightGBM gave, to 1e-12, with NaN rows', () => {
    expect(golden.length).toBeGreaterThanOrEqual(300);
    expect(golden.filter(row => row.x.some(Number.isNaN)).length).toBeGreaterThan(100);
    for (const row of golden) {
      expect(Math.abs(model.probability(row.x) - row.probability)).toBeLessThan(1e-12);
      expect(Math.abs(model.rawScore(row.x) - row.raw)).toBeLessThan(1e-12);
    }
  });

  it('TC-M10-12 the 0-100 score equals the one the Python measurement used', () => {
    for (const row of golden) {
      expect(Math.abs(toScoreExact(model.probability(row.x), map) - row.score)).toBeLessThan(1e-9);
    }
  });

  it('TC-M10-13 a flag opens exactly at score 50 and HIGH at 80, and both ends are 0 and 100', () => {
    expect(toScoreExact(map.open, map)).toBeCloseTo(50, 9);
    expect(toScoreExact(map.high, map)).toBeCloseTo(80, 9);
    expect(toScore(map.open, map)).toBe(50);
    expect(toScore(map.open * (1 - 1e-12), map)).toBe(49);
    expect(toScore(map.high, map)).toBe(80);
    expect(toScore(0, map)).toBe(0);
    expect(toScore(1, map)).toBe(100);
    expect(levelOfScore(49)).toBe('LOW');
    expect(levelOfScore(50)).toBe('MEDIUM');
    expect(levelOfScore(79)).toBe('MEDIUM');
    expect(levelOfScore(80)).toBe('HIGH');
  });

  it('TC-M10-14 probability >= threshold is the same as score >= 50 on every golden row', () => {
    for (const row of golden) {
      const p = model.probability(row.x);
      expect(toScore(p, map) >= 50).toBe(p >= map.open);
      expect(toScore(p, map) >= 80).toBe(p >= map.high);
    }
    expect(golden.filter(row => row.score >= 80).length).toBeGreaterThan(20);
  });

  it('TC-M10-15 the score is monotone in the probability', () => {
    const ps = golden.map(row => row.probability).sort((a, b) => a - b);
    let last = -1;
    for (const p of ps) {
      const s = toScoreExact(p, map);
      expect(s).toBeGreaterThanOrEqual(last);
      last = s;
    }
  });

  it('TC-M10-16 refuses NaN in a column that never had a missing value in training', () => {
    const row = [...golden[0].x];
    row[ML_V5_FEATURE_NAMES.indexOf('tx_count_10m')] = Number.NaN;
    expect(() => model.probability(row)).toThrow();
  });

  it('TC-M10-17 the model thresholds are the ones registered in lap 5b (md and evidence file agree)', () => {
    const evidence = JSON.parse(
      readFileSync(
        join(
          dir,
          '../../../../..',
          'docs/components/risk/evidence/ml-metrics-lgbm-v5-marks-20261205-s20261206-lap5b.json',
        ),
        'utf8',
      ),
    ) as { thresholds: Record<string, number>; highThreshold: number };
    expect(model.meta.marks?.map(mark => mark.threshold)).toEqual([
      evidence.thresholds['0'],
      evidence.thresholds['24'],
      evidence.thresholds['168'],
    ]);
    expect(model.meta.highThreshold).toBe(evidence.highThreshold);
  });
});
