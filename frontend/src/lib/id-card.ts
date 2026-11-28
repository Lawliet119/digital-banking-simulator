/**
 * The QR on the front of a chip ID card (CCCD), read in the browser only to show the preview card:
 * `number|old number|full name|ddmmyyyy|Nam or Nữ|permanent address|ddmmyyyy`. The api parses and
 * checks the same raw text again (backend `common/id-card`), so a rule kept here is about giving a
 * quick, clear message, never about trust.
 */
export interface IdCardPreview {
  /** The text exactly as read from the QR, sent to the api unchanged. */
  raw: string;
  idNumber: string;
  fullName: string;
  /** `YYYY-MM-DD` */
  dateOfBirth: string;
  gender: 'MALE' | 'FEMALE';
  permanentAddress: string;
  /** `YYYY-MM-DD` */
  issuedOn: string;
}

function isoDay(text: string): string | null {
  const match = /^(\d{2})(\d{2})(\d{4})$/.exec(text);
  if (!match) return null;
  const [, dd, mm, yyyy] = match;
  const date = new Date(Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd)));
  if (date.getUTCDate() !== Number(dd) || date.getUTCMonth() !== Number(mm) - 1) return null;
  return `${yyyy}-${mm}-${dd}`;
}

/** The preview of a QR text, or a sentence saying why it is not an ID card QR. */
export function readIdCardQr(raw: string): IdCardPreview | string {
  const fields = raw
    .normalize('NFC')
    .trim()
    .split('|')
    .map(field => field.trim());
  if (fields.length < 7) return 'Mã QR này không phải mã trên CCCD gắn chip.';
  const [idNumber = '', , fullName = '', birth = '', sex = '', permanentAddress = '', issued = ''] =
    fields;
  const dateOfBirth = isoDay(birth);
  const issuedOn = isoDay(issued);
  const gender = sex === 'Nam' ? 'MALE' : sex === 'Nữ' ? 'FEMALE' : null;
  if (!/^\d{12}$/.test(idNumber) || !fullName || !dateOfBirth || !issuedOn || !gender) {
    return 'Không đọc được đủ thông tin trên CCCD. Hãy dùng ảnh rõ nét của mã QR.';
  }
  return {
    raw,
    idNumber,
    fullName: fullName.replace(/\s+/g, ' '),
    dateOfBirth,
    gender,
    permanentAddress,
    issuedOn,
  };
}

/** `001090012345` → `•••• •••• 2345`: screens never show the whole number. */
export function maskIdNumber(idNumberOrLast4: string): string {
  return `•••• •••• ${idNumberOrLast4.slice(-4)}`;
}

/** `1990-03-15` → `15/03/1990` */
export function formatDay(iso: string): string {
  const [yyyy, mm, dd] = iso.split('-');
  return `${dd}/${mm}/${yyyy}`;
}

export const GENDER_LABEL: Record<'MALE' | 'FEMALE', string> = { MALE: 'Nam', FEMALE: 'Nữ' };

/**
 * A Vietnamese mobile number as typed → E.164 (`+84912345678`), or null. Mobile prefixes: 03, 05,
 * 07, 08, 09. Same rule as the api's.
 */
export function normalizePhoneNumber(text: string): string | null {
  const digits = text.replace(/[\s.()-]/g, '');
  const match = /^(?:\+84|84|0)([35789]\d{8})$/.exec(digits);
  return match ? `+84${match[1]}` : null;
}

/** `+84912345678` → `0912 345 678` */
export function formatPhoneNumber(e164: string): string {
  const local = e164.startsWith('+84') ? `0${e164.slice(3)}` : e164;
  return local.replace(/^(\d{4})(\d{3})(\d{3})$/, '$1 $2 $3');
}
