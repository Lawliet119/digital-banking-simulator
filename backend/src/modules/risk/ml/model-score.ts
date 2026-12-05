/**
 * The one score of the model (ML M10): a probability becomes a number from 0 to 100.
 *
 * The map is the one registered in `ml/marks-experiment-v4.md` and measured in Python by
 * `marks_common_v5.to_score`: piecewise linear in the log-odds, `1e-9 -> 0`, the open threshold -> 50,
 * the HIGH threshold -> 80, `1 - 1e-9 -> 100`. The probability is clipped to `[1e-9, 1 - 1e-9]` first,
 * as in Python, so a probability of exactly 0 or 1 cannot produce an infinity.
 *
 * The score of a flag is the integer part, so `probability >= openThreshold` is the same as
 * `score >= 50`: a flag opens at 50 and a HIGH one at 80, with no second rule to keep in step.
 */

/** The clip of the probability, and so the two ends of the map (scores 0 and 100). */
export const SCORE_CLIP = 1e-9;

export const SCORE_OPEN = 50;
export const SCORE_HIGH = 80;
export const SCORE_MAX = 100;

const logit = (p: number): number => {
  const clipped = Math.min(Math.max(p, SCORE_CLIP), 1 - SCORE_CLIP);
  return Math.log(clipped / (1 - clipped));
};

/** The thresholds that pin the map. Both are probabilities, `0 < open < high < 1`. */
export interface ScoreMap {
  readonly open: number;
  readonly high: number;
}

/** The unrounded score in [0, 100]. */
export function toScoreExact(probability: number, map: ScoreMap): number {
  if (!Number.isFinite(probability)) throw new RangeError('probability must be finite');
  if (!(map.open > 0 && map.open < map.high && map.high < 1)) {
    throw new RangeError('score map needs 0 < open < high < 1');
  }
  const x = logit(probability);
  const knots = [logit(SCORE_CLIP), logit(map.open), logit(map.high), logit(1 - SCORE_CLIP)];
  const scores = [0, SCORE_OPEN, SCORE_HIGH, SCORE_MAX];
  if (x <= knots[0]) return 0;
  if (x >= knots[3]) return SCORE_MAX;
  for (let i = 1; i < knots.length; i++) {
    if (x <= knots[i]) {
      const t = (x - knots[i - 1]) / (knots[i] - knots[i - 1]);
      return scores[i - 1] + t * (scores[i] - scores[i - 1]);
    }
  }
  return SCORE_MAX;
}

/**
 * The integer score of a flag. A probability at or above the open threshold gives at least 50 even
 * when the floating-point map lands a hair below it, and one below the threshold gives at most 49.
 */
export function toScore(probability: number, map: ScoreMap): number {
  if (probability >= map.open) {
    return Math.min(SCORE_MAX, Math.max(SCORE_OPEN, Math.floor(toScoreExact(probability, map))));
  }
  return Math.min(SCORE_OPEN - 1, Math.floor(toScoreExact(probability, map)));
}

export type ScoreLevel = 'LOW' | 'MEDIUM' | 'HIGH';

/** Under 50 nothing opens; 50 to 79 is MEDIUM; 80 and above is HIGH. */
export function levelOfScore(score: number): ScoreLevel {
  if (score >= SCORE_HIGH) return 'HIGH';
  if (score >= SCORE_OPEN) return 'MEDIUM';
  return 'LOW';
}
