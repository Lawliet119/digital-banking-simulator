/** Page sizes the list screens offer. */
export const PAGE_SIZES = [10, 20, 50] as const;

export function pageCount(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / size));
}

/** `page` kept inside 1..pages, so a shrinking list never leaves the view on a page that is gone. */
export function clampPage(page: number, total: number, size: number): number {
  return Math.min(Math.max(1, page), pageCount(total, size));
}

export function pageSlice<T>(items: readonly T[], page: number, size: number): T[] {
  const at = clampPage(page, items.length, size);
  return items.slice((at - 1) * size, at * size);
}

/** Page that holds the item at `index` (0-based) of the whole list. */
export function pageOfIndex(index: number, size: number): number {
  return Math.floor(Math.max(0, index) / size) + 1;
}

/** First, last, the current page and its neighbours; a gap of any size is one `'…'`. */
export function pageWindow(page: number, pages: number): (number | '…')[] {
  const out: (number | '…')[] = [];
  for (let n = 1; n <= pages; n++) {
    if (n === 1 || n === pages || Math.abs(n - page) <= 1) out.push(n);
    else if (out[out.length - 1] !== '…') out.push('…');
  }
  return out;
}

/** `{from, to}` shown as "from–to of total"; both 0 for an empty list. */
export function pageRange(page: number, total: number, size: number): { from: number; to: number } {
  if (total === 0) return { from: 0, to: 0 };
  const at = clampPage(page, total, size);
  return { from: (at - 1) * size + 1, to: Math.min(at * size, total) };
}
