import { describe, expect, it } from 'vitest';
import {
  formatDay,
  formatPhoneNumber,
  maskIdNumber,
  normalizePhoneNumber,
  readIdCardQr,
} from './id-card';

const qr = '001090012345||Nguyễn  Văn Mẫu|15031990|Nam|Số 1 Đường Mẫu, Hà Nội|01072021';

describe('readIdCardQr', () => {
  it('reads the fields of a card QR and keeps the raw text for the api', () => {
    expect(readIdCardQr(qr)).toEqual({
      raw: qr,
      idNumber: '001090012345',
      fullName: 'Nguyễn Văn Mẫu',
      dateOfBirth: '1990-03-15',
      gender: 'MALE',
      permanentAddress: 'Số 1 Đường Mẫu, Hà Nội',
      issuedOn: '2021-07-01',
    });
  });

  it('says plainly when the QR is not a card QR', () => {
    expect(readIdCardQr('https://example.com')).toBe('Mã QR này không phải mã trên CCCD gắn chip.');
  });

  it('says when the fields cannot be read', () => {
    expect(readIdCardQr(qr.replace('15031990', '31021990'))).toMatch(/Không đọc được/);
    expect(readIdCardQr(qr.replace('|Nam|', '|X|'))).toMatch(/Không đọc được/);
  });
});

describe('formatting', () => {
  it('masks the number, formats days and phone numbers', () => {
    expect(maskIdNumber('001090012345')).toBe('•••• •••• 2345');
    expect(maskIdNumber('2345')).toBe('•••• •••• 2345');
    expect(formatDay('1990-03-15')).toBe('15/03/1990');
    expect(formatPhoneNumber('+84912345678')).toBe('0912 345 678');
  });

  it('normalizes Vietnamese mobile numbers like the api', () => {
    expect(normalizePhoneNumber('0912 345 678')).toBe('+84912345678');
    expect(normalizePhoneNumber('+84387654321')).toBe('+84387654321');
    expect(normalizePhoneNumber('0212345678')).toBeNull();
    expect(normalizePhoneNumber('091234567')).toBeNull();
  });
});
