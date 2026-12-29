/** À importer avant les modules qui gardent une référence vers la console dès leur chargement. */
import { installReadableConsole } from '../utils/readableConsole.js';
import { describeError, isErrorDebugEnabled } from '../utils/errorMessages.js';

installReadableConsole();

/** Une erreur levée au chargement des modules précède tout gestionnaire : elle reste sans pile. */
export function reportLoadFailure(error: unknown): void {
  console.error(isErrorDebugEnabled() ? error : `\n❌ ${describeError(error)}\n`);
  process.exit(1);
}

process.on('uncaughtException', reportLoadFailure);
