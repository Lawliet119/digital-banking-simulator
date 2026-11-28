import jsQR from 'jsqr';
import QRCode from 'qrcode';
import { describe, expect, it } from 'vitest';
import { readIdCardQr } from '../src/lib/id-card';
import { sampleCardQr } from './id-card-qr';

/** RGBA pixels of a QR, as a canvas would give them to jsQR (4 px per module, 4-module margin). */
function pixels(text: string) {
  const { modules } = QRCode.create(text, { errorCorrectionLevel: 'M' });
  const scale = 4;
  const margin = 4;
  const side = (modules.size + margin * 2) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < modules.size; y++)
    for (let x = 0; x < modules.size; x++) {
      if (!modules.get(y, x)) continue;
      for (let dy = 0; dy < scale; dy++)
        for (let dx = 0; dx < scale; dx++) {
          const i = (((y + margin) * scale + dy) * side + (x + margin) * scale + dx) * 4;
          data[i] = data[i + 1] = data[i + 2] = 0;
        }
    }
  return { data, side };
}

describe('sample ID card QR', () => {
  it('survives the trip through a QR image, Vietnamese letters included, and reads as a card', () => {
    const text = sampleCardQr({
      fullName: 'Võ Ngọc Lan Anh',
      dateOfBirth: '2001-02-27',
      gender: 'FEMALE',
    });
    const { data, side } = pixels(text);
    const read = jsQR(data, side, side);
    expect(read?.data).toBe(text);
    expect(readIdCardQr(text)).toMatchObject({
      fullName: 'Võ Ngọc Lan Anh',
      dateOfBirth: '2001-02-27',
      gender: 'FEMALE',
    });
  });

  it('encodes sex and century in the number like a real card', () => {
    expect(sampleCardQr({ fullName: 'A', dateOfBirth: '1992-08-14', gender: 'MALE' })).toMatch(
      /^001092\d{6}\|/,
    );
    expect(
      sampleCardQr({ fullName: 'B', dateOfBirth: '2001-02-27', gender: 'FEMALE', province: '079' }),
    ).toMatch(/^079301\d{6}\|/);
  });
});
