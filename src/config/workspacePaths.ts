/**
 * src/config/workspacePaths.ts
 *
 * Emplacements portables de l'état d'exécution : rien n'est écrit dans le dossier courant.
 * Une installation lancée depuis les sources garde son état existant (session WhatsApp,
 * `.env`, index média) tant que l'utilisateur ne l'a pas déplacé.
 */

import { dirname, join, resolve } from 'node:path';
import { resolveWithinRoot, safeExistsSync } from '../utils/safeFs.js';
import {
  DEFAULTS_CONFIG_DIR,
  isPathInside,
  resolveConfigPath,
  resolveDataDir,
  resolveHiveHome,
  resolveSandboxDir,
  resolveTempDir,
} from './ConfigPathResolver.js';

const MCP_CONFIG_FILE = '.mcprc';
const TUI_CONNECTION_FILE = 'tui-connection.json';

/** Racine du paquet : `src/config/defaults` comme `dist/config/defaults` en sont à trois niveaux. */
export const PACKAGE_ROOT = dirname(dirname(dirname(DEFAULTS_CONFIG_DIR)));

const isSet = (value?: string): boolean => Boolean(value?.trim());

const hasCustomHome = (): boolean => isSet(process.env.HIVE_HOME_DIR);
const hasCustomDataDir = (): boolean => hasCustomHome() || isSet(process.env.HIVE_DATA_DIR);

/** @param marker Fichier qui prouve que le dossier contient un état réel, pas un dossier vide. */
function resolvePersistentDir(name: string, marker: string): string {
  const portableDir = resolveDataDir(name);
  if (hasCustomDataDir() || safeExistsSync(join(portableDir, marker))) return portableDir;
  const sourceDir = join(PACKAGE_ROOT, name);
  return safeExistsSync(join(sourceDir, marker)) ? sourceDir : portableDir;
}

export const resolveWhatsAppSessionDir = (): string =>
  resolvePersistentDir('session', 'creds.json');

export const resolveMediaDbDir = (): string =>
  resolvePersistentDir('mediaDB', 'media_embeddings.json');

/** `npm start` charge le `.env` du dépôt : tant qu'il existe, le menu doit écrire dans celui-là. */
export function resolveEnvFilePath(): string {
  const explicitPath = process.env.HIVE_ENV_FILE?.trim();
  if (explicitPath) return resolve(explicitPath);
  const sourcePath = join(PACKAGE_ROOT, '.env');
  return safeExistsSync(sourcePath) ? sourcePath : join(resolveHiveHome(), '.env');
}

export function resolveMcpConfigPath(): string {
  const configured = resolveConfigPath(MCP_CONFIG_FILE);
  return safeExistsSync(configured) ? configured : join(PACKAGE_ROOT, MCP_CONFIG_FILE);
}

/**
 * HIVE-MIND-TUI cherche ce fichier dans le dépôt voisin `../HIVE-MIND` : un lancement depuis
 * les sources doit donc continuer à l'écrire à la racine du dépôt.
 */
export function resolveTuiConnectionPath(): string {
  const explicitPath = process.env.HIVE_CONNECTION_PATH?.trim();
  if (explicitPath) return resolve(explicitPath);
  const isSourceCheckout = safeExistsSync(join(PACKAGE_ROOT, '.git'));
  return join(isSourceCheckout ? PACKAGE_ROOT : resolveHiveHome(), TUI_CONNECTION_FILE);
}

/** Skills livrées puis skills de l'utilisateur : à nom égal, la seconde remplace la première. */
export const resolveSkillRoots = (): string[] => [
  join(PACKAGE_ROOT, 'skills'),
  resolveDataDir('skills'),
];

/** `node_modules` du paquet, y compris quand npm place les dépendances à côté de lui. */
export const resolveNodeModulesDirs = (): string[] =>
  [join(PACKAGE_ROOT, 'node_modules'), dirname(PACKAGE_ROOT)].filter(
    (dir) => dir.endsWith('node_modules') && safeExistsSync(dir),
  );

function resolveCandidate(root: string, filePath: string): string | undefined {
  try {
    return resolveWithinRoot(root, filePath);
  } catch {
    return undefined;
  }
}

/**
 * Résout un fichier que l'agent veut envoyer. Seuls le bac à sable, le stockage et les
 * fichiers temporaires sont autorisés, liens symboliques résolus.
 */
export function resolveAgentFile(filePath: string): string {
  const roots = [resolveSandboxDir(), resolveDataDir('storage'), resolveTempDir()];
  const candidates = roots
    .map((root) => resolveCandidate(root, filePath))
    .filter((candidate) => candidate !== undefined);
  const resolved = candidates.find((candidate) => safeExistsSync(candidate)) ?? candidates.at(0);
  if (!resolved || !roots.some((root) => isPathInside(root, resolved))) {
    throw new Error(`Path outside allowed root: ${filePath}`);
  }
  return resolved;
}

/** Ancien bac à sable `./Sandbox1`, jamais déplacé automatiquement : l'utilisateur est averti. */
export function findUnmigratedSandbox(): string | undefined {
  const isCustom = isSet(process.env.HIVE_SANDBOX_DIR) || isSet(process.env.SANDBOX_DIR);
  const sourceSandbox = join(PACKAGE_ROOT, 'Sandbox1');
  return !isCustom && safeExistsSync(sourceSandbox) ? sourceSandbox : undefined;
}
