import { describe, expect, it } from 'vitest';
import { cashLines, cashTotal, NOTES, setNotes } from './cash-count';

describe('cash count', () => {
  it('writes the canonical string, largest note first, dropping empty rows', () => {
    let value = setNotes('', '100000', '2');
    value = setNotes(value, '500000', '10');
    expect(value).toBe('500000:10,100000:2');
    expect(setNotes(value, '100000', '')).toBe('500000:10');
    expect(setNotes(value, '500000', '0')).toBe('100000:2');
  });

  it('keeps digits only, without a leading zero', () => {
    expect(setNotes('', '1000', '0a5.')).toBe('1000:5');
  });

  it('adds the notes exactly, however large', () => {
    expect(cashTotal('500000:10,100000:2')).toBe(5_200_000n);
    expect(cashTotal('500000:999999999999')).toBe(499_999_999_999_500_000n);
    expect(cashTotal('')).toBe(0n);
  });

  it('gives a row for each of the nine notes, counted or not', () => {
    expect(NOTES).toHaveLength(9);
    expect(cashLines('2000:3').filter(line => line.count !== '')).toEqual([
      { note: '2000', count: '3', subtotal: 6000n },
    ]);
    expect(cashLines('')).toHaveLength(9);
  });
});
