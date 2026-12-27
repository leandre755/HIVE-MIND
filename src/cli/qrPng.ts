import { crc32, deflateSync } from 'node:zlib';
import QRCode from 'qrcode-terminal/vendor/QRCode/index.js';
import QRErrorCorrectLevel from 'qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PIXELS_PER_MODULE = 10;
/** Marge blanche imposée par la norme QR : sans elle, le code n'est pas détecté sur fond sombre. */
const QUIET_ZONE_MODULES = 4;
/** -1 : la bibliothèque choisit la plus petite version de QR code qui contient le texte. */
const AUTOMATIC_VERSION = -1;

function encodeChunk(type: string, data: Buffer): Buffer {
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, checksum]);
}

function encodeHeader(sizeInPixels: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(sizeInPixels, 0);
  header.writeUInt32BE(sizeInPixels, 4);
  header.writeUInt8(8, 8); // 8 bits par pixel ; les octets suivants, à 0, signifient niveaux de gris
  return header;
}

/** Encode un texte en QR code PNG, noir sur blanc. */
export function encodeQrPng(text: string): Buffer {
  const qr = new QRCode(AUTOMATIC_VERSION, QRErrorCorrectLevel.L);
  qr.addData(text);
  qr.make();

  const moduleCount = qr.getModuleCount();
  const size = (moduleCount + 2 * QUIET_ZONE_MODULES) * PIXELS_PER_MODULE;
  const bytesPerRow = size + 1; // chaque ligne PNG commence par un octet de filtre (0 = aucun)
  const pixels = Buffer.alloc(bytesPerRow * size, 0xff);

  for (let y = 0; y < size; y++) {
    const rowStart = y * bytesPerRow;
    pixels.writeUInt8(0, rowStart);
    const row = Math.floor(y / PIXELS_PER_MODULE) - QUIET_ZONE_MODULES;
    if (row < 0 || row >= moduleCount) continue;

    for (let col = 0; col < moduleCount; col++) {
      if (!qr.isDark(row, col)) continue;
      const start = rowStart + 1 + (col + QUIET_ZONE_MODULES) * PIXELS_PER_MODULE;
      pixels.fill(0, start, start + PIXELS_PER_MODULE);
    }
  }

  return Buffer.concat([
    PNG_SIGNATURE,
    encodeChunk('IHDR', encodeHeader(size)),
    encodeChunk('IDAT', deflateSync(pixels)),
    encodeChunk('IEND', Buffer.alloc(0)),
  ]);
}
