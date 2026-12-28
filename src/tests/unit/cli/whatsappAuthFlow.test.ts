import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { join } from 'node:path';
import prompts from 'prompts';
import { resolveTempDir } from '../../../config/ConfigPathResolver.js';
import { resolveWhatsAppSessionDir } from '../../../config/workspacePaths.js';
import { safeExistsSync, safeMkdirSync, safeWriteFileSync } from '../../../utils/safeFs.js';

interface TestCreds {
  registered: boolean;
  me?: { id: string };
  account?: object;
}

const RECONNECT_DELAY_MS = 1600;
const GLOBAL_TIMEOUT_MS = 120_000;
const qrImagePath = resolveTempDir('whatsapp-qr.png');

let creds: TestCreds;
let emitConnectionUpdate: (update: unknown) => void;

const makeWASocket = jest.fn(() => ({
  ev: {
    on: (event: string, handler: (update: unknown) => void) => {
      if (event === 'connection.update') emitConnectionUpdate = handler;
    },
    removeAllListeners: jest.fn(),
  },
  end: jest.fn(),
  requestPairingCode: async () => 'ABCD1234',
}));
const saveCreds = jest.fn(async () => {
  safeWriteFileSync(join(resolveWhatsAppSessionDir(), 'creds.json'), JSON.stringify(creds));
});
const fetchLatestBaileysVersion = jest.fn(async () => ({ version: [2, 3000, 0] }));

jest.unstable_mockModule('@whiskeysockets/baileys', () => ({
  makeWASocket,
  useMultiFileAuthState: async () => ({ state: { creds }, saveCreds }),
  fetchLatestBaileysVersion,
  DisconnectReason: {
    loggedOut: 401,
    connectionLost: 408,
    connectionClosed: 428,
    unavailableService: 503,
    restartRequired: 515,
  },
  Browsers: { ubuntu: jest.fn() },
  delay: async () => undefined,
}));

const { authenticateWhatsApp } = await import('../../../cli/whatsappAuthHelper.js');
const { isWhatsAppConnected } = await import('../../../cli/authSessionManager.js');

const closeWith = (statusCode: number) =>
  emitConnectionUpdate({
    connection: 'close',
    lastDisconnect: { date: new Date(), error: { output: { statusCode } } },
  });

/** Baileys laisse `registered` à false après un scan : seuls `me` et `account` sont remplis. */
const scanQrCode = () => {
  creds.me = { id: '33600000000:1@s.whatsapp.net' };
  creds.account = { details: 'signed-by-phone' };
};

describe('authenticateWhatsApp', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    makeWASocket.mockClear();
    creds = { registered: false };
    safeMkdirSync(resolveWhatsAppSessionDir(), { recursive: true });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('connects after a scan and keeps a session recognised by the menu', async () => {
    const authentication = authenticateWhatsApp('qr');
    await jest.advanceTimersByTimeAsync(100);

    emitConnectionUpdate({ qr: 'first-qr' });
    expect(safeExistsSync(qrImagePath)).toBe(true);

    scanQrCode();
    closeWith(515);
    await jest.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(makeWASocket).toHaveBeenCalledTimes(2);

    emitConnectionUpdate({ connection: 'open' });
    await jest.advanceTimersByTimeAsync(GLOBAL_TIMEOUT_MS);

    await expect(authentication).resolves.toBe(true);
    expect(isWhatsAppConnected()).toBe(true);
    expect(safeExistsSync(qrImagePath)).toBe(false);
  });

  it('shows a new QR code after a network drop that happens before the scan', async () => {
    const authentication = authenticateWhatsApp('qr');
    await jest.advanceTimersByTimeAsync(100);

    closeWith(428);
    await jest.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    expect(makeWASocket).toHaveBeenCalledTimes(2);

    emitConnectionUpdate({ qr: 'second-qr' });
    expect(safeExistsSync(qrImagePath)).toBe(true);

    await jest.advanceTimersByTimeAsync(GLOBAL_TIMEOUT_MS);
    await expect(authentication).resolves.toBe(false);
    expect(safeExistsSync(qrImagePath)).toBe(false);
    expect(safeExistsSync(resolveWhatsAppSessionDir())).toBe(false);
  });

  it('deletes a session revoked on the phone so that a new QR code can be shown', async () => {
    scanQrCode();
    await saveCreds();
    const authentication = authenticateWhatsApp('qr');
    await jest.advanceTimersByTimeAsync(100);

    closeWith(401);

    await expect(authentication).resolves.toBe(false);
    expect(safeExistsSync(resolveWhatsAppSessionDir())).toBe(false);
  });

  it('stops without deleting the session when a linked phone is refused', async () => {
    scanQrCode();
    await saveCreds();
    const authentication = authenticateWhatsApp('qr');
    await jest.advanceTimersByTimeAsync(100);

    closeWith(403);

    await expect(authentication).resolves.toBe(false);
    expect(makeWASocket).toHaveBeenCalledTimes(1);
    expect(isWhatsAppConnected()).toBe(true);
  });

  it.each([
    ['deletes an empty session', () => {}, false],
    ['keeps a linked session', scanQrCode, true],
  ])('%s when the login cannot start', async (_name, prepareCreds, isKept) => {
    prepareCreds();
    await saveCreds();
    fetchLatestBaileysVersion.mockRejectedValueOnce(new Error('offline'));

    await expect(authenticateWhatsApp('qr')).resolves.toBe(false);

    expect(makeWASocket).not.toHaveBeenCalled();
    expect(safeExistsSync(resolveWhatsAppSessionDir())).toBe(isKept);
  });

  it('removes the image when the user interrupts the login', async () => {
    const exit = jest.spyOn(process, 'exit').mockImplementation((() => {
      process.emit('exit', 0);
    }) as unknown as typeof process.exit);
    const listenersBefore = process.listenerCount('SIGINT');
    const authentication = authenticateWhatsApp('qr');
    await jest.advanceTimersByTimeAsync(100);
    emitConnectionUpdate({ qr: 'first-qr' });

    process.emit('SIGINT');

    expect(exit).toHaveBeenCalledWith(0);
    expect(safeExistsSync(qrImagePath)).toBe(false);

    closeWith(403);
    await authentication;
    expect(process.listenerCount('SIGINT')).toBe(listenersBefore);
  });

  it('connects with a pairing code confirmed on the phone', async () => {
    prompts.inject(['33600000000']);
    const authentication = authenticateWhatsApp('pairing');
    await jest.advanceTimersByTimeAsync(100);

    creds.me = { id: '33600000000@s.whatsapp.net' };
    creds.registered = true;
    closeWith(515);
    await jest.advanceTimersByTimeAsync(RECONNECT_DELAY_MS);
    emitConnectionUpdate({ connection: 'open' });

    await expect(authentication).resolves.toBe(true);
    expect(isWhatsAppConnected()).toBe(true);
  });

  it('stops at once when WhatsApp refuses the connection', async () => {
    const authentication = authenticateWhatsApp('qr');
    await jest.advanceTimersByTimeAsync(100);
    emitConnectionUpdate({ qr: 'first-qr' });

    closeWith(403);

    await expect(authentication).resolves.toBe(false);
    expect(makeWASocket).toHaveBeenCalledTimes(1);
    expect(safeExistsSync(qrImagePath)).toBe(false);
  });
});

describe('isWhatsAppConnected', () => {
  it('rejects a pairing code requested but never validated on the phone', async () => {
    creds = { registered: false, me: { id: '33600000000@s.whatsapp.net' } };
    safeMkdirSync(resolveWhatsAppSessionDir(), { recursive: true });
    await saveCreds();

    expect(isWhatsAppConnected()).toBe(false);
  });
});
