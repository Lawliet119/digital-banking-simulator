/**
 * The QR code printed on the front of a Vietnamese chip ID card (CCCD), as the sign-up flow reads it:
 *
 *   `<12-digit ID number>|<old 9-digit ID or empty>|<full name>|<ddmmyyyy birth date>|<Nam|Nữ>|<permanent address>|<ddmmyyyy issue date>`
 *
 * Newer cards may append fields after the seventh; they are ignored. The card itself is simulated
 * (the person uploads an image of such a QR), so what this module can check is that the content is
 * self-consistent the way a real card is:
 *   - the number is 12 digits, its first three are a province code (Circular 07/2016/TT-BCA, the 63
 *     codes printed on cards; the 2025 merger did not renumber cards),
 *   - its 4th digit encodes the sex and the century of birth, its 5th and 6th the year of birth, and
 *     both agree with the birth date and sex fields,
 *   - the holder is at least 18 and the issue date is neither in the future nor before birth.
 * Nothing here is trusted from the browser: the api parses the raw QR text again.
 */

export const MIN_AGE_YEARS = 18;

/** Province codes printed on CCCD numbers (63, Circular 07/2016/TT-BCA). */
const PROVINCES = new Set([
  '001',
  '002',
  '004',
  '006',
  '008',
  '010',
  '011',
  '012',
  '014',
  '015',
  '017',
  '019',
  '020',
  '022',
  '024',
  '025',
  '026',
  '027',
  '030',
  '031',
  '033',
  '034',
  '035',
  '036',
  '037',
  '038',
  '040',
  '042',
  '044',
  '045',
  '046',
  '048',
  '049',
  '051',
  '052',
  '054',
  '056',
  '058',
  '060',
  '062',
  '064',
  '066',
  '067',
  '068',
  '070',
  '072',
  '074',
  '075',
  '077',
  '079',
  '080',
  '082',
  '083',
  '084',
  '086',
  '087',
  '089',
  '091',
  '092',
  '093',
  '094',
  '095',
  '096',
]);

export type Gender = 'MALE' | 'FEMALE';

export interface IdCard {
  idNumber: string;
  fullName: string;
  /** `YYYY-MM-DD` */
  dateOfBirth: string;
  gender: Gender;
  permanentAddress: string;
  /** `YYYY-MM-DD` */
  issuedOn: string;
}

/** Why a QR was refused. UNREADABLE: not the card's format at all; INVALID: a field breaks a rule. */
export type IdCardProblem =
  | { kind: 'UNREADABLE' }
  | {
      kind: 'INVALID';
      field: 'idNumber' | 'fullName' | 'dateOfBirth' | 'gender' | 'permanentAddress' | 'issuedOn';
    }
  | { kind: 'UNDERAGE' };

export type IdCardResult = { ok: true; card: IdCard } | { ok: false; problem: IdCardProblem };

const NAME = /^[\p{L}][\p{L}\s.'-]{0,99}$/u;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** `ddmmyyyy` → `YYYY-MM-DD` when it is a real calendar day, else null. */
function parseDay(text: string): string | null {
  const match = /^(\d{2})(\d{2})(\d{4})$/.exec(text);
  if (!match) return null;
  const [, dd, mm, yyyy] = match;
  const day = Number(dd);
  const month = Number(mm);
  const year = Number(yyyy);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${yyyy}-${mm}-${dd}`;
}

/** The 4th digit of the ID number for a sex and a birth year (0/1 for 1900s, 2/3 for 2000s, ...). */
export function centuryDigit(gender: Gender, year: number): number | null {
  const century = Math.floor(year / 100) - 19; // 1900s → 0, 2000s → 1, ...
  if (century < 0 || century > 4) return null;
  return century * 2 + (gender === 'FEMALE' ? 1 : 0);
}

/** Whole years between `birth` and `today` (both `YYYY-MM-DD`). */
export function ageOn(birth: string, today: string): number {
  const [by, bm, bd] = birth.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty - by - (tm < bm || (tm === bm && td < bd) ? 1 : 0);
}

/**
 * Parses and checks the raw QR text. `today` is the Vietnam calendar day (`YYYY-MM-DD`) the age and
 * the issue date are measured against.
 */
export function parseIdCardQr(raw: string, today: string): IdCardResult {
  const text = raw.normalize('NFC').trim();
  if (text.length === 0 || text.length > 1000 || CONTROL.test(text)) {
    return { ok: false, problem: { kind: 'UNREADABLE' } };
  }
  const fields = text.split('|').map(field => field.trim());
  if (fields.length < 7) return { ok: false, problem: { kind: 'UNREADABLE' } };
  const [idNumber, , fullName, birth, sex, address, issued] = fields;

  if (!/^\d{12}$/.test(idNumber) || !PROVINCES.has(idNumber.slice(0, 3))) {
    return { ok: false, problem: { kind: 'INVALID', field: 'idNumber' } };
  }
  if (!NAME.test(fullName)) return { ok: false, problem: { kind: 'INVALID', field: 'fullName' } };
  const dateOfBirth = parseDay(birth);
  if (!dateOfBirth || dateOfBirth > today) {
    return { ok: false, problem: { kind: 'INVALID', field: 'dateOfBirth' } };
  }
  const gender: Gender | null = sex === 'Nam' ? 'MALE' : sex === 'Nữ' ? 'FEMALE' : null;
  if (!gender) return { ok: false, problem: { kind: 'INVALID', field: 'gender' } };
  if (address.length < 5 || address.length > 300) {
    return { ok: false, problem: { kind: 'INVALID', field: 'permanentAddress' } };
  }
  const issuedOn = parseDay(issued);
  if (!issuedOn || issuedOn > today || issuedOn < dateOfBirth) {
    return { ok: false, problem: { kind: 'INVALID', field: 'issuedOn' } };
  }

  // The number must say the same sex, century and year as the fields printed beside it.
  const year = Number(dateOfBirth.slice(0, 4));
  if (
    Number(idNumber[3]) !== centuryDigit(gender, year) ||
    idNumber.slice(4, 6) !== dateOfBirth.slice(2, 4)
  ) {
    return { ok: false, problem: { kind: 'INVALID', field: 'idNumber' } };
  }
  if (ageOn(dateOfBirth, today) < MIN_AGE_YEARS)
    return { ok: false, problem: { kind: 'UNDERAGE' } };

  return {
    ok: true,
    card: {
      idNumber,
      fullName: fullName.replace(/\s+/g, ' '),
      dateOfBirth,
      gender,
      permanentAddress: address,
      issuedOn,
    },
  };
}
