import { describe, expect, it } from 'vitest';
import { formatContribution, formatModelScore, mlBars } from './ml-contribution';

describe('mlBars', () => {
  it('scales every bar against the largest effect, keeping the sign as a direction', () => {
    expect(
      mlBars([
        { label: 'a', contribution: 1.8 },
        { label: 'b', contribution: -0.9 },
        { label: 'c', contribution: 0.45 },
      ]),
    ).toEqual([
      { label: 'a', contribution: 1.8, percent: 100, raises: true },
      { label: 'b', contribution: -0.9, percent: 50, raises: false },
      { label: 'c', contribution: 0.45, percent: 25, raises: true },
    ]);
  });

  it('does not divide by zero when every effect is zero or the list is empty', () => {
    expect(mlBars([{ label: 'a', contribution: 0 }]).map(bar => bar.percent)).toEqual([0]);
    expect(mlBars([])).toEqual([]);
  });

  it('treats a negative effect larger than a positive one as the reference', () => {
    const bars = mlBars([
      { label: 'a', contribution: 0.5 },
      { label: 'b', contribution: -2 },
    ]);
    expect(bars.map(bar => bar.percent)).toEqual([25, 100]);
  });
});

describe('formatModelScore', () => {
  it('writes a plain decimal with a comma, never a percentage', () => {
    expect(formatModelScore(0.005394810875904343)).toBe('0,0054');
    expect(formatModelScore(0.0213)).toBe('0,021');
    expect(formatModelScore(0.10508542398757115)).toBe('0,105');
    expect(formatModelScore(0.2533)).toBe('0,253');
    expect(formatModelScore(0.47)).toBe('0,470');
    expect(formatModelScore(1)).toBe('1,000');
    expect(formatModelScore(0)).toBe('0');
    expect(formatModelScore(0.00001)).toBe('< 0,0001');
    for (const value of [0.0054, 0.2533, 0.99]) expect(formatModelScore(value)).not.toContain('%');
  });

  it('shows a dash for anything that is not a value in [0, 1]', () => {
    for (const bad of [Number.NaN, Infinity, -0.1, 1.2]) expect(formatModelScore(bad)).toBe('–');
  });
});

describe('formatContribution', () => {
  it('writes the sign with a real minus and one decimal', () => {
    expect(formatContribution(1.8)).toBe('+1,8');
    expect(formatContribution(-0.6)).toBe('−0,6');
    expect(formatContribution(0)).toBe('0,0');
    expect(formatContribution(0.04)).toBe('0,0');
    expect(formatContribution(-0.04)).toBe('0,0');
  });

  it('shows a dash for a value that is not finite', () => {
    expect(formatContribution(Number.NaN)).toBe('–');
  });
});
