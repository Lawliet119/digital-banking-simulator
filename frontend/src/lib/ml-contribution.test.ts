import { describe, expect, it } from 'vitest';
import { formatContribution, formatModelOutput, mlBars } from './ml-contribution';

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

describe('formatModelOutput', () => {
  it('keeps small values readable and uses a decimal comma', () => {
    expect(formatModelOutput(0.0054)).toBe('0,54%');
    expect(formatModelOutput(0.0213)).toBe('2,1%');
    expect(formatModelOutput(0.47)).toBe('47%');
    expect(formatModelOutput(0)).toBe('0,00%');
    expect(formatModelOutput(1)).toBe('100%');
  });

  it('shows a dash for anything that is not a value in [0, 1]', () => {
    for (const bad of [Number.NaN, Infinity, -0.1, 1.2]) expect(formatModelOutput(bad)).toBe('–');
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
