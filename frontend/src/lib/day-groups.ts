const VIETNAM_OFFSET_MS = 7 * 3_600_000;

/** The Vietnam calendar day (`YYYY-MM-DD`) of an API timestamp, or `null` when it is not a date. */
export function vietnamDayKey(iso: string): string | null {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : new Date(time + VIETNAM_OFFSET_MS).toISOString().slice(0, 10);
}

/** `Hôm nay`, `Hôm qua`, or `dd/mm/yyyy`, for a day key relative to `now`. */
export function dayLabel(key: string, now: Date): string {
  const today = new Date(now.getTime() + VIETNAM_OFFSET_MS).toISOString().slice(0, 10);
  const yesterday = new Date(now.getTime() + VIETNAM_OFFSET_MS - 86_400_000)
    .toISOString()
    .slice(0, 10);
  if (key === today) return 'Hôm nay';
  if (key === yesterday) return 'Hôm qua';
  const [year, month, day] = key.split('-');
  return `${day}/${month}/${year}`;
}

export interface DayGroup<T> {
  key: string;
  label: string;
  items: T[];
}

/**
 * Groups items that are already newest-first by Vietnam day, keeping their order. An item whose
 * timestamp is not a date goes in the group of the item before it (or the first group).
 */
export function groupByDay<T>(
  items: readonly T[],
  at: (item: T) => string,
  now: Date,
): DayGroup<T>[] {
  const groups: DayGroup<T>[] = [];
  for (const item of items) {
    const key = vietnamDayKey(at(item)) ?? groups[groups.length - 1]?.key ?? '';
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.items.push(item);
    else groups.push({ key, label: key ? dayLabel(key, now) : '', items: [item] });
  }
  return groups;
}
