import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path/posix';
import { isSamePath, resolveSandboxDir } from '../../config/ConfigPathResolver.js';
import {
  safeExistsSync,
  safeMkdirSync,
  safePath,
  safeReaddirSync,
  safeStatSync,
  safeUnlinkSync,
  safeWritePrivateFileSync,
} from '../../utils/safeFs.js';

/** Nom distinctif : les recherches ignorent ce dossier, pas ceux de l'utilisateur. */
export const RESULTS_DIRECTORY = 'hive_tool_results';
const RETENTION_MS = 3 * 24 * 60 * 60 * 1000;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_FILES = 1_000;

/** Des barres obliques, que bash accepte aussi sous Windows. */
const resultsDirectory = (): string =>
  safePath(resolveSandboxDir(RESULTS_DIRECTORY)).replaceAll('\\', '/');

/**
 * Vrai pour le dossier lui-même. Toutes les conversations y écrivent : seul le chemin exact d'un
 * fichier, impossible à deviner, donne accès à un résultat.
 */
export function isResultsDirectory(path: string): boolean {
  return safeExistsSync(path) && isSamePath(path, resultsDirectory());
}

/** Vrai si ce chemin, trouvé dans un texte, mène à un résultat enregistré ici. */
export function isSavedResult(path: string): boolean {
  return dirname(path) === resultsDirectory() && safeExistsSync(path);
}

/** Un fichier verrouillé ou un lien cassé ne doit pas empêcher de supprimer les autres. */
function attempt<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch (error: unknown) {
    console.warn("[ToolResults] Un ancien résultat n'a pas pu être supprimé :", error);
    return undefined;
  }
}

/** Supprime les fichiers trop vieux, puis les plus anciens quand le dossier est trop gros. */
function prune(directory: string, newestName: string): void {
  const files = safeReaddirSync(directory)
    .filter((name) => name !== newestName)
    .flatMap((name) => {
      const path = `${directory}/${name}`;
      const stats = attempt(() => safeStatSync(path));
      return stats?.isFile() ? [{ path, size: stats.size, mtimeMs: stats.mtimeMs }] : [];
    })
    .sort((first, second) => second.mtimeMs - first.mtimeMs);

  const oldestAllowed = Date.now() - RETENTION_MS;
  let totalBytes = safeStatSync(`${directory}/${newestName}`).size;
  for (const [index, { path, size, mtimeMs }] of files.entries()) {
    totalBytes += size;
    const isExcess = totalBytes > MAX_TOTAL_BYTES || index + 1 >= MAX_FILES;
    if (mtimeMs < oldestAllowed || isExcess) attempt(() => safeUnlinkSync(path));
  }
}

/**
 * Garde le texte complet d'un résultat dans le bac à sable, où les outils de lecture ont accès.
 * Renvoie son chemin, ou `null` si l'écriture a échoué : l'outil a réussi, lui, et son résultat
 * coupé reste utile.
 */
export function saveFullText(toolName: string, text: string): string | null {
  try {
    const directory = resultsDirectory();
    safeMkdirSync(directory, { recursive: true });
    const safeName = toolName.replaceAll(/\W/g, '_').slice(0, 60);
    const fileName = `${safeName}-${randomUUID()}.txt`;
    const path = `${directory}/${fileName}`;
    safeWritePrivateFileSync(path, text);
    prune(directory, fileName);
    return path;
  } catch (error: unknown) {
    console.warn('[ToolResults] Résultat complet non enregistré :', error);
    return null;
  }
}
