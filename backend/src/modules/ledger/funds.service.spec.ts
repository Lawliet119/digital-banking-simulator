import { fillMinutes, maskName } from './funds.service';

describe('funds (ADR-17 UI) helpers', () => {
  it('maskName keeps the first and the last word only', () => {
    expect(maskName('Nguyễn Thị Minh Anh')).toBe('Nguyễn ••• Anh');
    expect(maskName('  Trần   Hà ')).toBe('Trần ••• Hà');
    expect(maskName('Bảo')).toBe('Bảo •••');
    expect(maskName('')).toBe('Người ủng hộ');
    expect(maskName(null)).toBe('Người ủng hộ');
  });

  it('fillMinutes gives 30 buckets ending with the current minute, zeros where none', () => {
    const now = new Date('2026-11-29T10:43:27.000Z');
    const at = (iso: string) => new Date(iso);
    const out = fillMinutes(
      [
        { minute: at('2026-11-29T10:43:00.000Z'), donations: 7 },
        { minute: at('2026-11-29T10:14:00.000Z'), donations: 2 },
        { minute: at('2026-11-29T10:13:00.000Z'), donations: 99 }, // outside the window
      ],
      now,
    );
    expect(out).toHaveLength(30);
    expect(out[0]).toEqual({ minute: '2026-11-29T10:14:00.000Z', donations: 2 });
    expect(out[29]).toEqual({ minute: '2026-11-29T10:43:00.000Z', donations: 7 });
    expect(out.slice(1, 29).every(b => b.donations === 0)).toBe(true);
  });
});
