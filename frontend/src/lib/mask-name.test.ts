import { describe, expect, it } from 'vitest';
import { maskName } from './mask-name';

describe('maskName (ADR-17, same rule as the server)', () => {
  it('keeps the first and the last word', () => {
    expect(maskName('Nguyễn Thị Minh Anh')).toBe('Nguyễn ••• Anh');
    expect(maskName('  Trần   Hà ')).toBe('Trần ••• Hà');
  });
  it('one word, or none', () => {
    expect(maskName('Bình')).toBe('Bình •••');
    expect(maskName('')).toBe('Người ủng hộ');
    expect(maskName(undefined)).toBe('Người ủng hộ');
  });
});
