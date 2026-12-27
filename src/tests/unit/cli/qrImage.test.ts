import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { dirname } from 'node:path';
import { inflateSync } from 'node:zlib';
import { resolveTempDir } from '../../../config/ConfigPathResolver.js';
import {
  safeExistsSync,
  safeMkdirSync,
  safeReadFileSyncBuffer,
  safeReaddirSync,
  safeRemoveDirectorySync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

const open = jest.fn<(path: string) => Promise<unknown>>();
jest.unstable_mockModule('open', () => ({ default: open }));

const { encodeQrPng } = await import('../../../cli/qrPng.js');
const { createQrImageFile } = await import('../../../cli/qrImageFile.js');

const imagePath = resolveTempDir('whatsapp-qr.png');
const PIXELS_PER_MODULE = 10;
const IDAT_LENGTH_OFFSET = 33;

/** Lit la couleur d'un module, marge comprise : 0 = noir, 255 = blanc. */
function readModules(png: Buffer): (row: number, col: number) => number {
  const bytesPerRow = png.readUInt32BE(16) + 1;
  const dataStart = IDAT_LENGTH_OFFSET + 8;
  const dataLength = png.readUInt32BE(IDAT_LENGTH_OFFSET);
  const pixels = inflateSync(png.subarray(dataStart, dataStart + dataLength));
  return (row, col) =>
    pixels.readUInt8(row * PIXELS_PER_MODULE * bytesPerRow + 1 + col * PIXELS_PER_MODULE);
}

describe('encodeQrPng', () => {
  it('draws a square QR code in black on white with a quiet zone of 4 modules', () => {
    const png = encodeQrPng('hello');
    const colorAt = readModules(png);
    const topRowOfFinder = Array.from({ length: 13 }, (_, col) => colorAt(4, col));

    expect(png.subarray(1, 4).toString('ascii')).toBe('PNG');
    // Version 1 : 21 modules + 2 marges de 4
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([290, 290]);
    expect(topRowOfFinder).toEqual([
      255,
      255,
      255,
      255,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      255,
      topRowOfFinder[12],
    ]);
    expect(Array.from({ length: 29 }, (_, col) => colorAt(3, col))).toEqual(Array(29).fill(255));
  });
});

describe('createQrImageFile', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    open.mockReset().mockResolvedValue(undefined);
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    safeRemoveDirectorySync(dirname(imagePath));
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
    safeRemoveDirectorySync(dirname(imagePath));
  });

  const simulateDesktop = () => {
    for (const name of ['CI', 'HEADLESS', 'SSH_CONNECTION', 'SSH_TTY', 'HIVE_OPEN_QR']) {
      Reflect.deleteProperty(process.env, name);
    }
    process.env.NODE_ENV = 'production';
    process.env.DISPLAY = ':0';
  };

  it('replaces the image when the QR code changes, then removes it', () => {
    const image = createQrImageFile();

    image.update('first');
    expect(safeReadFileSyncBuffer(imagePath)).toEqual(encodeQrPng('first'));

    image.update('second');
    expect(safeReadFileSyncBuffer(imagePath)).toEqual(encodeQrPng('second'));
    expect(safeReaddirSync(dirname(imagePath))).toEqual(['whatsapp-qr.png']);

    image.remove();
    expect(safeExistsSync(imagePath)).toBe(false);
    expect(() => image.remove()).not.toThrow();
  });

  it('opens the image viewer once on a desktop', () => {
    simulateDesktop();
    const image = createQrImageFile();

    image.update('first');
    image.update('second');

    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(imagePath);
  });

  it.each([
    ['HEADLESS', 'true'],
    ['CI', 'true'],
    ['SSH_CONNECTION', '10.0.0.1 22'],
    ['HIVE_OPEN_QR', '0'],
  ])('does not open the image viewer when %s=%s', (name, value) => {
    simulateDesktop();
    Reflect.set(process.env, name, value);

    createQrImageFile().update('first');

    expect(open).not.toHaveBeenCalled();
    expect(safeExistsSync(imagePath)).toBe(true);
  });

  it('only warns when the viewer cannot be opened', async () => {
    simulateDesktop();
    open.mockRejectedValue(new Error('no viewer'));

    createQrImageFile().update('first');
    await Promise.resolve();
    await Promise.resolve();

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('no viewer'));
  });

  it('only warns when the image cannot be written or removed', () => {
    safeMkdirSync(imagePath, { recursive: true });
    const image = createQrImageFile();

    expect(() => image.update('first')).not.toThrow();
    expect(() => image.remove()).not.toThrow();

    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(open).not.toHaveBeenCalled();
  });

  it('only warns when the temporary folder cannot be created', () => {
    safeMkdirSync(dirname(dirname(imagePath)), { recursive: true });
    safeWriteFileSync(dirname(imagePath), 'a file instead of a folder');

    expect(() => createQrImageFile().update('first')).not.toThrow();
    expect(console.warn).toHaveBeenCalledTimes(1);
  });
});
