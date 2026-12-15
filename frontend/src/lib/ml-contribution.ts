/** One of the (at most three) features that moved the shadow model's score, as the API returns it. */
export interface MlContribution {
  label: string;
  contribution: number;
}

/** A bar of the model block: its width is relative to the largest effect shown, never to a fixed scale. */
export interface MlBar extends MlContribution {
  /** 0..100, the share of the largest absolute contribution in the list. */
  percent: number;
  /** True when the feature pushed the score up (toward a flag). */
  raises: boolean;
}

/**
 * The bars of the three largest effects. The width only compares them with each other: a contribution
 * is in log-odds, so there is no natural 0..100 scale. The sign decides the direction and the text.
 */
export function mlBars(items: readonly MlContribution[]): MlBar[] {
  const largest = Math.max(0, ...items.map(item => Math.abs(item.contribution)));
  return items.map(item => ({
    ...item,
    percent:
      largest === 0 ? 0 : Math.min(100, Math.round((Math.abs(item.contribution) / largest) * 100)),
    raises: item.contribution > 0,
  }));
}

/**
 * A model score as a plain decimal with a decimal comma: `0,0054`, `0,021`, `0,253`. Never a percentage:
 * the models are trained with a heavy class weight and are not calibrated (ADR-19), so a score only
 * means something next to the threshold of the same model, and a `%` would read as a fraud probability.
 */
export function formatModelScore(value: number): string {
  if (!Number.isFinite(value) || value < 0 || value > 1) return '–';
  if (value === 0) return '0';
  if (value < 0.0001) return '< 0,0001';
  const text = value >= 0.1 ? value.toFixed(3) : value.toPrecision(2);
  return text.replace('.', ',');
}

/** A signed number in log-odds with one decimal and a real minus sign: `+1,8`, `−0,6`. */
export function formatContribution(value: number): string {
  if (!Number.isFinite(value)) return '–';
  const text = Math.abs(value).toFixed(1).replace('.', ',');
  if (Number(text.replace(',', '.')) === 0) return '0,0';
  return `${value > 0 ? '+' : '−'}${text}`;
}
