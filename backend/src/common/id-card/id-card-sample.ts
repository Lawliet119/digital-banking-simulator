import { randomInt } from 'node:crypto';
import { centuryDigit, type Gender } from './id-card';

/**
 * A made-up ID card QR text in the real card's format, for tests, the demo seed and the sample image
 * generator. Never a real person: random number unless one is given, and the address says it is a
 * sample. Unlisted fields get values that pass every check of `parseIdCardQr`.
 */
export interface SampleIdCard {
  fullName: string;
  /** `YYYY-MM-DD`, default a random day in 1970-2000 */
  dateOfBirth?: string;
  gender?: Gender;
  /** default 001 (Hà Nội) */
  province?: string;
  /** the last six digits; default random */
  serial?: string;
  permanentAddress?: string;
  /** `YYYY-MM-DD`, default 2021-07-01 */
  issuedOn?: string;
}

const pad = (value: number, size: number) => String(value).padStart(size, '0');
const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;

export function sampleIdNumber(
  dateOfBirth: string,
  gender: Gender,
  province = '001',
  serial?: string,
) {
  const year = Number(dateOfBirth.slice(0, 4));
  const digit = centuryDigit(gender, year);
  if (digit === null) throw new Error(`No ID number for birth year ${year}`);
  return `${province}${digit}${dateOfBirth.slice(2, 4)}${serial ?? pad(randomInt(1_000_000), 6)}`;
}

export function sampleIdCardQr(card: SampleIdCard): string {
  const dateOfBirth =
    card.dateOfBirth ??
    `${randomInt(1970, 2001)}-${pad(randomInt(1, 13), 2)}-${pad(randomInt(1, 29), 2)}`;
  const gender = card.gender ?? 'FEMALE';
  const idNumber = sampleIdNumber(dateOfBirth, gender, card.province, card.serial);
  return [
    idNumber,
    '',
    card.fullName,
    ddmmyyyy(dateOfBirth),
    gender === 'MALE' ? 'Nam' : 'Nữ',
    card.permanentAddress ?? 'Số 1 Đường Mẫu, Phường Mẫu, Thành phố Mẫu',
    ddmmyyyy(card.issuedOn ?? '2021-07-01'),
  ].join('|');
}

/** A valid Vietnamese mobile number for tests: 09 followed by eight random digits. */
export function samplePhoneNumber(): string {
  return `09${pad(randomInt(100_000_000), 8)}`;
}

/**
 * A name as a card prints it: tests often number their people ("Khách 3"), but a card name has no
 * digits or punctuation, so each digit becomes a letter (0 → A … 9 → J) and anything else that is not
 * a letter, space, dot, apostrophe or hyphen is dropped.
 */
export function cardName(name: string): string {
  return name
    .replace(/\d/g, digit => String.fromCharCode(65 + Number(digit)))
    .replace(/[^\p{L}\s.'-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The body of `POST /v1/customers/me` for a made-up person: a fresh card and phone each call. The
 * profile's name is `cardName(fullName)`.
 */
export function sampleSignUp(
  fullName: string,
  card: Omit<SampleIdCard, 'fullName'> = {},
  transactionPin: string = SAMPLE_TRANSACTION_PIN,
): { idCardQr: string; phoneNumber: string; transactionPin: string } {
  return {
    idCardQr: sampleIdCardQr({ ...card, fullName: cardName(fullName) }),
    phoneNumber: samplePhoneNumber(),
    transactionPin,
  };
}

/**
 * The transaction PIN (ADR-18) every sample customer gets. A made-up number for tests, the demo
 * seed and the load tests; it passes the sign-up rules (not repeated, not a run, not a birth date
 * of a sample card). A real customer picks their own.
 */
export const SAMPLE_TRANSACTION_PIN = '482915';
