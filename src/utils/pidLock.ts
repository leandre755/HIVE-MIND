/**
 * utils/pidLock.ts
 * Système de verrouillage par PID pour éviter les instances multiples
 */

import {
  safeExistsSync,
  safeMkdirSync,
  safeReadFileSync,
  safeUnlinkSync,
  safeWriteFileSync,
} from './safeFs.js';
import path from 'path';
import { resolveDataDir } from '../config/ConfigPathResolver.js';
import { PACKAGE_ROOT } from '../config/workspacePaths.js';

const resolvePidFile = (): string => path.join(resolveDataDir(), 'hive-mind.pid');

/** Une version antérieure encore lancée depuis les sources tient son verrou ici. */
const LEGACY_PID_FILE = path.join(PACKAGE_ROOT, '.hive-mind.pid');

function getRunningPid(filePath: string): number | undefined {
  if (!safeExistsSync(filePath)) return undefined;
  try {
    const pid = parseInt(safeReadFileSync(filePath, 'utf8'), 10);
    if (isNaN(pid)) return undefined;
    process.kill(pid, 0);
    return pid;
  } catch (e) {
    const err = e as { code?: string };
    if (err.code === 'EPERM') {
      console.error(
        '\x1b[31m[CRITICAL] Another instance is running but we lack permissions.\x1b[0m',
      );
      process.exit(1);
    }
    if (err.code !== 'ESRCH') throw e;
  }
  return undefined;
}

/**
 * Acquiert un verrou PID pour empêcher l'exécution de plusieurs instances
 * @throws {Error} Si une autre instance est déjà en cours.
 */
export function acquireLock(): void {
  const pidFile = resolvePidFile();
  for (const lockFile of [pidFile, LEGACY_PID_FILE]) {
    const oldPid = getRunningPid(lockFile);
    if (!oldPid) continue;
    console.error(
      `\x1b[31m[CRITICAL] Another instance of HIVE-MIND is already running (PID: ${oldPid}, lock: ${lockFile}).\x1b[0m`,
    );
    console.error(
      '\x1b[31m[CRITICAL] Starting a second instance would cause WhatsApp session conflicts.\x1b[0m',
    );
    process.exit(1);
  }

  if (safeExistsSync(pidFile)) {
    console.log('[Startup] Found stale PID file. Cleaning up...');
  }
  safeMkdirSync(path.dirname(pidFile), { recursive: true });
  safeWriteFileSync(pidFile, process.pid.toString());
}

/**
 * Libère le verrou PID en supprimant le fichier .pid
 */
export function releaseLock(): void {
  const pidFile = resolvePidFile();
  try {
    if (safeExistsSync(pidFile)) {
      const content = safeReadFileSync(pidFile, 'utf8');
      const currentPid = parseInt(content, 10);
      if (currentPid === process.pid) {
        safeUnlinkSync(pidFile);
      }
    }
  } catch {
    // Échec silencieux lors de la fermeture
  }
}

/**
 * Vérifie si un verrou existe et est valide
 */
export function isLocked(): boolean {
  const pidFile = resolvePidFile();
  if (!safeExistsSync(pidFile)) return false;
  try {
    const content = safeReadFileSync(pidFile, 'utf8');
    const oldPid = parseInt(content, 10);
    process.kill(oldPid, 0);
    return true;
  } catch {
    return false;
  }
}

export default {
  acquireLock,
  releaseLock,
  isLocked,
};
