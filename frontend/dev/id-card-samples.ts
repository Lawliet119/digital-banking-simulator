// `npm run id-card:samples [dir]`: PNG images of made-up ID card QR codes for testing sign-up by
// hand, one per case. Each run makes new card numbers (a card can open one customer only).
// Default folder: id-card-samples/ (gitignored).
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import QRCode from 'qrcode';
import { sampleCardQr } from './id-card-qr.ts';

const dir = resolve(process.argv[2] ?? 'id-card-samples');
mkdirSync(dir, { recursive: true });

const cases: [file: string, text: string][] = [
  [
    'hop-le-nam-1992.png',
    sampleCardQr({
      fullName: 'Phạm Minh Khang',
      dateOfBirth: '1992-08-14',
      gender: 'MALE',
      province: '001',
      permanentAddress: 'Số 8 Ngõ Mẫu, Phường Mẫu, Hà Nội',
    }),
  ],
  [
    'hop-le-nu-2001.png',
    sampleCardQr({
      fullName: 'Võ Ngọc Lan Anh',
      dateOfBirth: '2001-02-27',
      gender: 'FEMALE',
      province: '079',
      permanentAddress: 'Số 25 Đường Mẫu, Phường Mẫu, TP Hồ Chí Minh',
    }),
  ],
  [
    'hop-le-nam-1985.png',
    sampleCardQr({
      fullName: 'Đặng Quốc Huy',
      dateOfBirth: '1985-11-03',
      gender: 'MALE',
      province: '048',
      permanentAddress: 'Số 3 Đường Mẫu, Phường Mẫu, Đà Nẵng',
    }),
  ],
  [
    'chua-du-18-tuoi.png',
    sampleCardQr({
      fullName: 'Lý Gia Bảo',
      dateOfBirth: '2012-05-20',
      gender: 'MALE',
      issuedOn: '2024-06-01',
    }),
  ],
  [
    'so-cccd-sai-nam-sinh.png',
    sampleCardQr({
      fullName: 'Trịnh Thu Trang',
      dateOfBirth: '1996-04-09',
      gender: 'FEMALE',
    }).replace(/^(\d{4})\d{2}/, '$185'),
  ],
  ['khong-phai-qr-cccd.png', 'https://example.com/day-khong-phai-cccd'],
];

for (const [file, text] of cases) {
  writeFileSync(
    resolve(dir, file),
    await QRCode.toBuffer(text, { errorCorrectionLevel: 'M', margin: 4, scale: 8 }),
  );
  console.log(`${file}  ${text}`);
}
console.log(`\n${cases.length} ảnh trong ${dir}`);
