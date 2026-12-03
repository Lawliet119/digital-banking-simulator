import { describe, expect, it } from 'vitest';
import { dayLabel, groupByDay, vietnamDayKey } from './day-groups';

const NOW = new Date('2026-12-04T10:00:00.000Z'); // 17:00 on 4 Dec in Vietnam

describe('vietnamDayKey', () => {
  it('moves a late-evening UTC time to the next Vietnam day', () => {
    expect(vietnamDayKey('2026-12-03T18:30:00.000Z')).toBe('2026-12-04');
    expect(vietnamDayKey('2026-12-03T16:30:00.000Z')).toBe('2026-12-03');
  });

  it('is null for something that is not a date', () => {
    expect(vietnamDayKey('soon')).toBeNull();
  });
});

describe('dayLabel', () => {
  it('names today and yesterday, dates the rest', () => {
    expect(dayLabel('2026-12-04', NOW)).toBe('Hôm nay');
    expect(dayLabel('2026-12-03', NOW)).toBe('Hôm qua');
    expect(dayLabel('2026-11-30', NOW)).toBe('30/11/2026');
  });
});

describe('groupByDay', () => {
  const rows = [
    { id: 1, at: '2026-12-04T09:00:00.000Z' },
    { id: 2, at: '2026-12-03T20:00:00.000Z' }, // 03:00 on 4 Dec in Vietnam: still today
    { id: 3, at: '2026-12-03T05:00:00.000Z' },
    { id: 4, at: '2026-11-28T05:00:00.000Z' },
  ];

  it('keeps order and cuts a group at each Vietnam day', () => {
    const groups = groupByDay(rows, row => row.at, NOW);
    expect(groups.map(group => group.label)).toEqual(['Hôm nay', 'Hôm qua', '28/11/2026']);
    expect(groups.map(group => group.items.map(row => row.id))).toEqual([[1, 2], [3], [4]]);
  });

  it('is empty for no items', () => {
    expect(groupByDay([], () => '', NOW)).toEqual([]);
  });
});
