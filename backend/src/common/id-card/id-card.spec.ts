import { ageOn, centuryDigit, parseIdCardQr } from './id-card';
import { sampleIdCardQr, sampleIdNumber, samplePhoneNumber } from './id-card-sample';
import { normalizePhoneNumber } from './phone-number';

const TODAY = '2026-11-28';
const valid = '001090012345||Nguyễn Văn Mẫu|15031990|Nam|Số 1 Đường Mẫu, Hà Nội|01072021';

describe('parseIdCardQr', () => {
  it('reads every field of a well-formed card', () => {
    expect(parseIdCardQr(valid, TODAY)).toEqual({
      ok: true,
      card: {
        idNumber: '001090012345',
        fullName: 'Nguyễn Văn Mẫu',
        dateOfBirth: '1990-03-15',
        gender: 'MALE',
        permanentAddress: 'Số 1 Đường Mẫu, Hà Nội',
        issuedOn: '2021-07-01',
      },
    });
  });

  it('ignores fields a newer card appends after the seventh', () => {
    expect(parseIdCardQr(`${valid}|Tên cha|Tên mẹ`, TODAY).ok).toBe(true);
  });

  it('reads a woman born in the 2000s (4th digit 3)', () => {
    const qr = '079304000001||Trần Thị Mẫu|01012004|Nữ|Số 2 Đường Mẫu, TP HCM|01012022';
    expect(parseIdCardQr(qr, TODAY)).toMatchObject({ ok: true, card: { gender: 'FEMALE' } });
  });

  it.each([
    ['empty', ''],
    ['not the card format', 'https://example.com/not-a-card'],
    ['too few fields', '001090012345||Nguyễn Văn Mẫu|15031990|Nam'],
    ['a control character', valid.replace('Mẫu|', 'Mẫu\u0007|')],
  ])('refuses %s as unreadable', (_case, qr) => {
    expect(parseIdCardQr(qr, TODAY)).toEqual({ ok: false, problem: { kind: 'UNREADABLE' } });
  });

  it.each([
    ['an 11-digit number', valid.replace('001090012345', '00119001234'), 'idNumber'],
    ['an unknown province', valid.replace('001090012345', '003190012345'), 'idNumber'],
    [
      'a sex digit that says female',
      valid.replace('001090012345', '001090012345'.replace(/^0010/, '0011')),
      'idNumber',
    ],
    [
      'a year that disagrees with the birth date',
      valid.replace('001090012345', '001085012345'),
      'idNumber',
    ],
    ['a name with digits', valid.replace('Nguyễn Văn Mẫu', 'Nguyễn 123'), 'fullName'],
    ['31 February', valid.replace('15031990', '31021990'), 'dateOfBirth'],
    ['an unknown sex', valid.replace('|Nam|', '|Khác|'), 'gender'],
    ['a too short address', valid.replace('Số 1 Đường Mẫu, Hà Nội', 'HN'), 'permanentAddress'],
    ['an issue date in the future', valid.replace('01072021', '01012030'), 'issuedOn'],
    ['an issue date before birth', valid.replace('01072021', '01011980'), 'issuedOn'],
  ])('refuses %s', (_case, qr, field) => {
    expect(parseIdCardQr(qr, TODAY)).toEqual({ ok: false, problem: { kind: 'INVALID', field } });
  });

  it('refuses a holder under 18, and accepts them on their 18th birthday', () => {
    const qr = (birth: string) =>
      `${sampleIdNumber(`${birth.slice(4)}-${birth.slice(2, 4)}-${birth.slice(0, 2)}`, 'MALE')}||Lê Văn Trẻ|${birth}|Nam|Số 3 Đường Mẫu, Huế|01012026`;
    expect(parseIdCardQr(qr('29112008'), TODAY)).toEqual({
      ok: false,
      problem: { kind: 'UNDERAGE' },
    });
    expect(parseIdCardQr(qr('28112008'), TODAY).ok).toBe(true);
  });

  it('normalizes the name to NFC with single spaces', () => {
    const decomposed = valid.replace('Nguyễn Văn Mẫu', 'Nguyễn  Văn Mẫu');
    expect(parseIdCardQr(decomposed, TODAY)).toMatchObject({
      ok: true,
      card: { fullName: 'Nguyễn Văn Mẫu' },
    });
  });
});

describe('helpers', () => {
  it('encodes sex and century in the 4th digit', () => {
    expect(centuryDigit('MALE', 1999)).toBe(0);
    expect(centuryDigit('FEMALE', 1999)).toBe(1);
    expect(centuryDigit('MALE', 2000)).toBe(2);
    expect(centuryDigit('FEMALE', 2004)).toBe(3);
    expect(centuryDigit('MALE', 1899)).toBeNull();
  });

  it('counts whole years', () => {
    expect(ageOn('2008-11-29', TODAY)).toBe(17);
    expect(ageOn('2008-11-28', TODAY)).toBe(18);
  });

  it('makes sample cards that always pass, and different numbers each time', () => {
    const a = sampleIdCardQr({ fullName: 'Mẫu Một' });
    const b = sampleIdCardQr({ fullName: 'Mẫu Hai', gender: 'MALE', dateOfBirth: '2001-02-03' });
    expect(parseIdCardQr(a, TODAY).ok).toBe(true);
    expect(parseIdCardQr(b, TODAY)).toMatchObject({
      ok: true,
      card: { gender: 'MALE', dateOfBirth: '2001-02-03' },
    });
    expect(a.split('|')[0]).not.toBe(sampleIdCardQr({ fullName: 'Mẫu Một' }).split('|')[0]);
  });
});

describe('normalizePhoneNumber', () => {
  it.each([
    ['0912345678', '+84912345678'],
    ['0912 345 678', '+84912345678'],
    ['+84 912-345-678', '+84912345678'],
    ['84387654321', '+84387654321'],
  ])('reads %s', (text, e164) => {
    expect(normalizePhoneNumber(text)).toBe(e164);
  });

  it.each(['091234567', '0212345678', '+1 415 555 0100', 'abc', ''])('refuses %s', text => {
    expect(normalizePhoneNumber(text)).toBeNull();
  });

  it('makes sample numbers that pass', () => {
    expect(normalizePhoneNumber(samplePhoneNumber())).not.toBeNull();
  });
});
