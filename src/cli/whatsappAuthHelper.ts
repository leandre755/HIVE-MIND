import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  delay,
  type WASocket,
  type ConnectionState,
  type AuthenticationState,
} from '@whiskeysockets/baileys';
import createPinoLogger from 'pino';
import qrcode from 'qrcode-terminal';
import promptsPkg from 'prompts';
import { disconnectWhatsApp } from './authSessionManager.js';
import { resolveWhatsAppSessionDir } from '../config/workspacePaths.js';
import { safeMkdirSync } from '../utils/safeFs.js';
import { isPairedWithPhone } from '../utils/whatsappCreds.js';
import { createQrImageFile } from './qrImageFile.js';

const prompts = promptsPkg;

export type WhatsAppAuthMode = 'qr' | 'pairing';

interface BoomErrorPayload {
  output?: {
    statusCode?: number;
  };
}

/** Options globales pour les prompts WhatsApp afin de fermer le CLI proprement sur Ctrl+C */
const PROMPT_OPTIONS = {
  onCancel: () => {
    console.log("\n👋 Annulation par l'utilisateur. Fermeture...");
    process.exit(0);
  },
};

/**
 * Demande le numéro de téléphone à l'utilisateur de manière synchrone avant l'initialisation du socket.
 */
async function promptForPhoneNumber(): Promise<string | null> {
  try {
    const response = await prompts(
      {
        type: 'text',
        name: 'phoneNumber',
        message:
          'Entrez votre numéro de téléphone (au format international sans +, ex: 33612345678):',
        validate: (val: string) =>
          /^\d{8,15}$/.test(val.replace(/\D/g, ''))
            ? true
            : 'Veuillez entrer un numéro valide composé de 8 à 15 chiffres.',
      },
      PROMPT_OPTIONS,
    );

    const cleanPhone = (response.phoneNumber || '').replace(/\D/g, '');
    if (!cleanPhone) {
      console.log('⚠️ Numéro invalide.');
      return null;
    }
    return cleanPhone;
  } catch (err) {
    console.error('❌ Erreur lors de la saisie du numéro de téléphone:', err);
    return null;
  }
}

/**
 * Obtient le code de couplage auprès de WhatsApp une fois le handshake Noise complété.
 *
 * Applique un délai fixe de 3000ms après création du socket (pattern Toxic-MD pair.js:99-100)
 * pour laisser le WebSocket ET le handshake de chiffrement Noise se compléter avant d'envoyer
 * l'IQ 'link_code_companion_reg'. Un envoi prématuré (sur un canal non encore chiffré) est
 * rejeté silencieusement par WhatsApp et aucune notification push n'atteint le téléphone.
 */
async function executePairingRequest(sock: WASocket, cleanPhone: string): Promise<boolean> {
  try {
    console.log(`\n⏳ Demande du code de couplage pour ${cleanPhone}...`);
    await delay(3000);

    const code = await sock.requestPairingCode(cleanPhone);
    if (!code) {
      throw new Error("Aucun code retourné par l'API WhatsApp");
    }

    const formattedCode = code.match(/.{1,4}/g)?.join('-') || code;
    console.log(`\n🔑 VOTRE CODE DE COUPLAGE WHATSAPP: \x1b[1;\x1b[32m${formattedCode}\x1b[0m\n`);
    console.log(
      'Ouvrez WhatsApp sur votre téléphone > Appareils connectés > Connecter un appareil > Se connecter avec un code.',
    );
    console.log(
      '⏳ En attente de la saisie et validation du code sur votre téléphone (délai max 2 minutes)...\n',
    );
    return true;
  } catch (err) {
    console.error(
      '❌ Échec de la demande du code de couplage:',
      err instanceof Error ? err.message : String(err),
    );
    return false;
  }
}

/**
 * Coupures qu'une nouvelle connexion peut résoudre pendant une connexion par QR code. Les autres
 * codes sont des refus de WhatsApp : insister ne ferait que répéter la même demande.
 */
const TRANSIENT_DISCONNECT_CODES: ReadonlySet<number> = new Set([
  DisconnectReason.restartRequired,
  DisconnectReason.connectionClosed,
  DisconnectReason.connectionLost,
  DisconnectReason.unavailableService,
]);

/**
 * Gère la fermeture de connexion intermédiaire et les reconnexions transitoires.
 */
export function handleConnectionClose(
  lastDisconnect: Partial<ConnectionState>['lastDisconnect'],
  pairingRequested: boolean,
  isPaired: boolean,
  isFinished: boolean,
  onReconnect: () => void,
  onFail: () => void,
): void {
  if (isFinished) return;

  const error = lastDisconnect?.error;
  const statusCode = (error as BoomErrorPayload | undefined)?.output?.statusCode;
  console.log(
    `[WhatsApp] Connexion fermée (code ${statusCode ?? 'inconnu'} : ${error?.message ?? 'raison inconnue'})`,
  );

  if (statusCode === DisconnectReason.loggedOut) {
    console.log('❌ WhatsApp déconnecté ou session révoquée.');
    onFail();
    // Une session révoquée empêcherait WhatsApp de proposer un nouveau QR code.
    disconnectWhatsApp();
    return;
  }

  // Cas nominal du succès : dès que le code ou le QR code est validé sur le
  // téléphone, `creds.update` enregistre l'association, PUIS WhatsApp ferme la
  // connexion avec le statut 515 (restartRequired). C'est un restart attendu :
  // le socket DOIT être recréé pour finaliser la session authentifiée. Sans
  // cette reconnexion, on attend un `connection === 'open'` qui n'arrive jamais
  // et l'authentification tourne jusqu'au timeout ("impossible de se connecter").
  const isTransient = statusCode !== undefined && TRANSIENT_DISCONNECT_CODES.has(statusCode);
  if (pairingRequested || isTransient) {
    console.log(
      isPaired
        ? '🔄 Finalisation de la session authentifiée...'
        : '🔄 Reconnexion intermédiaire au réseau WhatsApp...',
    );
    onReconnect();
    return;
  }

  onFail();
}

export interface SocketContext {
  mode: WhatsAppAuthMode;
  isPairedLive: () => boolean;
  pairingState: { requested: boolean };
  isFinishedLive: () => boolean;
  finish: (result: boolean) => void;
  reconnect: () => void;
  showQrImage: (qr: string) => void;
}

export function processConnectionUpdate(
  update: Partial<ConnectionState>,
  ctx: SocketContext,
): void {
  const { connection, lastDisconnect, qr } = update;

  if (qr && ctx.mode === 'qr') {
    console.log('\n📱 Scannez ce QR Code avec WhatsApp sur votre téléphone:\n');
    qrcode.generate(qr, { small: true });
    ctx.showQrImage(qr);
  }

  if (connection === 'open' && ctx.isPairedLive()) {
    console.log('\n✅ WhatsApp connecté et authentifié avec succès !\n');
    ctx.finish(true);
    return;
  }

  if (connection === 'close') {
    handleConnectionClose(
      lastDisconnect,
      ctx.pairingState.requested,
      ctx.isPairedLive(),
      ctx.isFinishedLive(),
      ctx.reconnect,
      () => ctx.finish(false),
    );
  }
}

/**
 * Nettoie et déconnecte un socket actif en purgeant ses écouteurs d'événements.
 */
export function cleanupActiveSocket(socket: WASocket | null): void {
  if (!socket) return;
  try {
    socket.ev.removeAllListeners('creds.update');
    socket.ev.removeAllListeners('connection.update');
    void Promise.resolve(socket.end(undefined)).catch(() => {
      // Ignore async socket cleanup error
    });
  } catch {
    // Ignore socket cleanup error
  }
}

/**
 * Programme une reconnexion en annulant tout timer de reconnexion existant.
 */
export function scheduleReconnect(
  currentTimer: NodeJS.Timeout | null,
  onReconnect: () => void,
  delayMs = 1500,
): NodeJS.Timeout {
  if (currentTimer) clearTimeout(currentTimer);
  return setTimeout(onReconnect, delayMs);
}

/**
 * Traite le cycle complet d'authentification WhatsApp avec reconnexion automatique
 * et attente effective de la confirmation par téléphone.
 */
export async function authenticateWhatsApp(mode: WhatsAppAuthMode): Promise<boolean> {
  let cleanPhone = '';

  if (mode === 'pairing') {
    const phoneInput = await promptForPhoneNumber();
    if (!phoneInput) {
      return false;
    }
    cleanPhone = phoneInput;
  }

  console.log("\n[WhatsApp] Initialisation de l'authentification...\n");

  let state: AuthenticationState | undefined;

  try {
    const sessionDir = resolveWhatsAppSessionDir();
    safeMkdirSync(sessionDir, { recursive: true });
    const authResult = await useMultiFileAuthState(sessionDir);
    state = authResult.state;
    const { saveCreds } = authResult;

    const { version } = await fetchLatestBaileysVersion();
    const logger = createPinoLogger({ level: 'silent' });

    const authState = state;

    return await new Promise<boolean>((resolvePromise) => {
      let isFinished = false;
      let activeSocket: WASocket | null = null;
      let reconnectTimer: NodeJS.Timeout | null = null;
      const pairingState = { requested: false };
      const qrImage = createQrImageFile();
      // Ctrl+C pendant l'attente du scan : sans cela, l'image resterait sur le disque.
      const exitOnInterrupt = () => process.exit(0);
      process.once('exit', qrImage.remove);
      process.once('SIGINT', exitOnInterrupt);

      const finish = (result: boolean) => {
        if (isFinished) return;
        isFinished = true;
        clearTimeout(globalTimer);
        if (reconnectTimer) clearTimeout(reconnectTimer);
        cleanupActiveSocket(activeSocket);
        qrImage.remove();
        process.off('exit', qrImage.remove);
        process.off('SIGINT', exitOnInterrupt);

        const finalize = async () => {
          // En cas de succès, on force le flush disque des creds (incluant me.id)
          // AVANT de résoudre : le menu relit creds.json immédiatement au retour et
          // les derniers `creds.update` sont persistés de façon asynchrone. Sans ce
          // flush explicite, isWhatsAppConnected() peut lire un creds.json incomplet
          // et afficher un faux "DÉCONNECTÉ" alors que la session est valide.
          if (result) {
            try {
              await saveCreds();
            } catch {
              // Ignore save error : le fichier peut déjà être écrit par le listener
            }
          } else if (!isPairedWithPhone(authState.creds)) {
            disconnectWhatsApp();
          }
          resolvePromise(result);
        };

        void finalize();
      };

      const globalTimer = setTimeout(() => {
        console.error("\n❌ Temps d'attente dépassé (2 minutes). Authentification annulée.\n");
        finish(false);
      }, 120000);

      const startSock = () => {
        if (isFinished) return;
        cleanupActiveSocket(activeSocket);

        const sock = makeWASocket({
          version,
          logger,
          auth: authState,
          printQRInTerminal: false,
          browser: Browsers.ubuntu('Chrome'),
        });
        activeSocket = sock;

        sock.ev.on('creds.update', saveCreds);

        const connectionContext: SocketContext = {
          mode,
          isPairedLive: () => isPairedWithPhone(authState.creds),
          pairingState,
          isFinishedLive: () => isFinished,
          finish,
          reconnect: () => {
            reconnectTimer = scheduleReconnect(reconnectTimer, startSock);
          },
          showQrImage: qrImage.update,
        };

        sock.ev.on('connection.update', (update: Partial<ConnectionState>) => {
          processConnectionUpdate(update, connectionContext);
        });

        if (mode === 'pairing' && !pairingState.requested && !isPairedWithPhone(authState.creds)) {
          pairingState.requested = true;
          void executePairingRequest(sock, cleanPhone).then((ok) => {
            if (!ok) finish(false);
          });
        }
      };

      startSock();
    });
  } catch (err) {
    console.error(
      "❌ Échec de l'initialisation WhatsApp:",
      err instanceof Error ? err.message : String(err),
    );
    if (!state || !isPairedWithPhone(state.creds)) {
      disconnectWhatsApp();
    }
    return false;
  }
}
