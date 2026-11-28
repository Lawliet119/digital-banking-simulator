import { randomInt } from 'node:crypto';

/**
 * Made-up ID card (CCCD) QR texts in the real card's format, for browser tests and for the sample
 * images of manual testing. Never a real person: the number's last six digits are random (so each
 * run is a new card: the api refuses a card used twice) and the address says it is a sample.
 */
export interface SampleCard {
  fullName: string;
  /** `YYYY-MM-DD` */
  dateOfBirth: string;
  gender: 'MALE' | 'FEMALE';
  /** default 001 (Hà Nội) */
  province?: string;
  /** `YYYY-MM-DD`, default 2021-07-01 */
  issuedOn?: string;
  permanentAddress?: string;
}

const ddmmyyyy = (iso: string) => `${iso.slice(8, 10)}${iso.slice(5, 7)}${iso.slice(0, 4)}`;

export function sampleCardQr(card: SampleCard): string {
  const year = Number(card.dateOfBirth.slice(0, 4));
  const digit = (Math.floor(year / 100) - 19) * 2 + (card.gender === 'FEMALE' ? 1 : 0);
  const serial = String(randomInt(1_000_000)).padStart(6, '0');
  const number = `${card.province ?? '001'}${digit}${card.dateOfBirth.slice(2, 4)}${serial}`;
  return [
    number,
    '',
    card.fullName,
    ddmmyyyy(card.dateOfBirth),
    card.gender === 'MALE' ? 'Nam' : 'Nữ',
    card.permanentAddress ?? 'Số 1 Đường Mẫu, Phường Mẫu, Thành phố Mẫu',
    ddmmyyyy(card.issuedOn ?? '2021-07-01'),
  ].join('|');
}
