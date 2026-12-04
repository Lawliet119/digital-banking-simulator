import { describe, expect, it } from 'vitest';
import { clampPage, pageCount, pageOfIndex, pageRange, pageSlice, pageWindow } from './pagination';

describe('pageCount and clampPage', () => {
  it('has at least one page, even for an empty list', () => {
    expect(pageCount(0, 10)).toBe(1);
    expect(pageCount(10, 10)).toBe(1);
    expect(pageCount(11, 10)).toBe(2);
  });

  it('keeps the page inside the list', () => {
    expect(clampPage(0, 27, 10)).toBe(1);
    expect(clampPage(9, 27, 10)).toBe(3);
    expect(clampPage(3, 5, 10)).toBe(1);
  });
});

describe('pageSlice', () => {
  const items = Array.from({ length: 27 }, (_, i) => i + 1);

  it('cuts the page asked for', () => {
    expect(pageSlice(items, 1, 10)).toEqual(items.slice(0, 10));
    expect(pageSlice(items, 3, 10)).toEqual([21, 22, 23, 24, 25, 26, 27]);
  });

  it('falls back to the last page when the page is past the end', () => {
    expect(pageSlice(items, 9, 10)).toEqual([21, 22, 23, 24, 25, 26, 27]);
  });
});

describe('pageOfIndex', () => {
  it('maps a position in the whole list to its page', () => {
    expect(pageOfIndex(0, 10)).toBe(1);
    expect(pageOfIndex(9, 10)).toBe(1);
    expect(pageOfIndex(10, 10)).toBe(2);
    expect(pageOfIndex(26, 10)).toBe(3);
  });
});

describe('pageWindow', () => {
  it('lists every page of a short list', () => {
    expect(pageWindow(1, 3)).toEqual([1, 2, 3]);
  });

  it('collapses gaps to one ellipsis', () => {
    expect(pageWindow(1, 10)).toEqual([1, 2, '…', 10]);
    expect(pageWindow(5, 10)).toEqual([1, '…', 4, 5, 6, '…', 10]);
    expect(pageWindow(10, 10)).toEqual([1, '…', 9, 10]);
  });
});

describe('pageRange', () => {
  it('counts from 1 and stops at the total', () => {
    expect(pageRange(1, 27, 10)).toEqual({ from: 1, to: 10 });
    expect(pageRange(3, 27, 10)).toEqual({ from: 21, to: 27 });
  });

  it('is empty for an empty list', () => {
    expect(pageRange(1, 0, 10)).toEqual({ from: 0, to: 0 });
  });
});
