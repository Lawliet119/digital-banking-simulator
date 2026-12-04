import { describe, expect, it } from 'vitest';
import {
  formatDateTime,
  fromVietnamInput,
  hasPassed,
  vietnamDayEnd,
  vietnamDayStart,
  vietnamInputValue,
} from './dates';

describe('Vietnam day bounds', () => {
  it('starts a day at 17:00 UTC of the day before', () => {
    expect(vietnamDayStart('2026-03-15')).toBe('2026-03-14T17:00:00.000Z');
  });

  it('ends a day at the start of the next one (exclusive)', () => {
    expect(vietnamDayEnd('2026-03-15')).toBe('2026-03-15T17:00:00.000Z');
    expect(vietnamDayEnd('2026-12-31')).toBe('2026-12-31T17:00:00.000Z');
  });

  it.each(['', '2026-3-5', '2026-02-30', '2026-13-01', 'yesterday'])('refuses %j', day => {
    expect(vietnamDayStart(day)).toBeNull();
    expect(vietnamDayEnd(day)).toBeNull();
  });
});

describe('formatDateTime', () => {
  it('shows Vietnam time', () => {
    expect(formatDateTime('2026-03-14T17:30:00.000000Z')).toContain('00:30:00');
  });

  it('returns a malformed value unchanged', () => {
    expect(formatDateTime('not a date')).toBe('not a date');
  });
});

describe('the end of a donation drive in a datetime-local input (Vietnam time)', () => {
  it('shows an API time as Vietnam wall time and reads it back with the +07:00 zone', () => {
    expect(vietnamInputValue('2026-12-31T16:59:00.000Z')).toBe('2026-12-31T23:59');
    expect(fromVietnamInput('2026-12-31T23:59')).toBe('2026-12-31T16:59:00.000Z');
    expect(vietnamInputValue(null)).toBe('');
  });

  it('refuses a value that is not a real minute', () => {
    expect(fromVietnamInput('2026-02-30T10:00')).toBeNull();
    expect(fromVietnamInput('2026-12-31')).toBeNull();
    expect(fromVietnamInput('')).toBeNull();
  });

  it('tells whether the time has come', () => {
    const now = Date.parse('2026-12-31T17:00:00.000Z');
    expect(hasPassed('2026-12-31T17:00:00.000Z', now)).toBe(true);
    expect(hasPassed('2026-12-31T17:00:00.001Z', now)).toBe(false);
    expect(hasPassed(null, now)).toBe(false);
  });
});
