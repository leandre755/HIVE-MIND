import { dirname } from 'node:path';
import open from 'open';
import { resolveTempDir } from '../config/ConfigPathResolver.js';
import {
  safeExistsSync,
  safeMkdirSync,
  safeUnlinkSync,
  safeWritePrivateFileSync,
} from '../utils/safeFs.js';
import { encodeQrPng } from './qrPng.js';

export interface QrImageFile {
  /** Écrit l'image, ou remplace la précédente quand WhatsApp renouvelle le QR code. */
  update: (qr: string) => void;
  remove: () => void;
}

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function canOpenImageViewer(): boolean {
  const {
    HIVE_OPEN_QR,
    HEADLESS,
    CI,
    NODE_ENV,
    SSH_CONNECTION,
    SSH_TTY,
    DISPLAY,
    WAYLAND_DISPLAY,
  } = process.env;
  if (HIVE_OPEN_QR === '0' || HIVE_OPEN_QR === 'false') return false;
  if (HEADLESS === 'true' || CI === 'true' || NODE_ENV === 'test') return false;
  if (SSH_CONNECTION || SSH_TTY) return false;
  return process.platform !== 'linux' || Boolean(DISPLAY || WAYLAND_DISPLAY);
}

/**
 * Image PNG du QR code de connexion, plus fiable à scanner que son rendu dans le terminal.
 * Aucune erreur n'interrompt la connexion : le QR code du terminal reste utilisable.
 */
export function createQrImageFile(): QrImageFile {
  const imagePath = resolveTempDir('whatsapp-qr.png');
  let isViewerOpened = false;
  let isRenewal = false;

  const openOnce = () => {
    if (isViewerOpened || !canOpenImageViewer()) return;
    isViewerOpened = true;
    open(imagePath).catch((err: unknown) => {
      console.warn(`⚠️ Ouverture automatique de l'image impossible : ${describeError(err)}`);
    });
  };

  return {
    update: (qr) => {
      try {
        safeMkdirSync(dirname(imagePath), { recursive: true });
        safeWritePrivateFileSync(imagePath, encodeQrPng(qr));
        console.log(`🖼️  Image du QR code : ${imagePath}`);
        if (isRenewal) {
          console.log("   QR code renouvelé : rouvrez l'image si elle affiche encore l'ancien.");
        }
        isRenewal = true;
      } catch (err) {
        console.warn(`⚠️ Image du QR code non créée : ${describeError(err)}`);
        return;
      }
      openOnce();
    },
    remove: () => {
      try {
        if (safeExistsSync(imagePath)) safeUnlinkSync(imagePath);
      } catch (err) {
        console.warn(`⚠️ Image du QR code non supprimée (${imagePath}) : ${describeError(err)}`);
      }
    },
  };
}
