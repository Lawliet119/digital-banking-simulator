import { maskName } from './mask-name';

describe('maskName', () => {
  it('keeps the first and the last word only', () => {
    expect(maskName('Nguyễn Thị Minh Anh')).toBe('Nguyễn ••• Anh');
    expect(maskName('  Trần   Hà ')).toBe('Trần ••• Hà');
    expect(maskName('Bảo')).toBe('Bảo •••');
  });

  it('never returns any middle word', () => {
    expect(maskName('Phạm Thị Hồng')).not.toContain('Thị');
  });

  it('answers the placeholder for an empty name', () => {
    expect(maskName('')).toBe('Người ủng hộ');
    expect(maskName(null)).toBe('Người ủng hộ');
    expect(maskName(undefined, 'Khách hàng')).toBe('Khách hàng');
  });
});
