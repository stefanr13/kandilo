import { describe, expect, it } from 'vitest';
import QRCode from 'qrcode';
import jsQR from 'jsqr';
import { normalizeTicketCode } from './ticketCamera';

describe('buyer QR and gate scanner interoperability', () => {
  it('round-trips a high-entropy ticket token locally without an external image service', () => {
    const token = 'kandilo-ticket:fixture_' + 'a1B2c3D4e5F6g7H8'.repeat(4);
    const qr = QRCode.create(token, { errorCorrectionLevel: 'M' });
    const scale = 6; const margin = 4;
    const size = (qr.modules.size + margin * 2) * scale;
    const pixels = new Uint8ClampedArray(size * size * 4);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const row = Math.floor(y / scale) - margin;
      const col = Math.floor(x / scale) - margin;
      const black = row >= 0 && col >= 0 && row < qr.modules.size && col < qr.modules.size && qr.modules.get(row, col);
      const offset = (y * size + x) * 4;
      pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = black ? 0 : 255;
      pixels[offset + 3] = 255;
    }
    const decoded = jsQR(pixels, size, size)?.data;
    expect(decoded).toBe(token);
    expect(normalizeTicketCode(decoded ?? '')).toBe(token);
  });
});
