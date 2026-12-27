/**
 * src/config/workspacePaths.ts
 *
 * Emplacements portables de l'état d'exécution : rien n'est écrit dans le dossier courant.
 */

import { dirname, join, resolve } from 'node:path';
import { resolveWithinRoot, safeExistsSync } from '../utils/safeFs.js';
import {
  DEFAULTS_CONFIG_DIR,
  isPathInside,
  resolveDataDir,
  resolveHiveHome,
  resolveSandboxDir,
  resolveTempDir,
  resolveUserConfigDir,
} from './ConfigPathResolver.js';

/** Racine du paquet : `src/config/defaults` comme `dist/config/defaults` en sont à trois niveaux. */
export const PACKAGE_ROOT = dirname(dirname(dirname(DEFAULTS_CONFIG_DIR)));

export const resolveWhatsAppSessionDir = (): string => resolveDataDir('session');

export const resolveEnvFilePath = (): string => join(resolveHiveHome(), '.env');

export function resolveTuiConnectionPath(): string {
  const explicitPath = process.env.HIVE_CONNECTION_PATH?.trim();
  return explicitPath ? resolve(explicitPath) : join(resolveUserConfigDir(), 'tui-connection.json');
}

/** Skills livrées puis skills de l'utilisateur : à nom égal, la seconde remplace la première. */
export const resolveSkillRoots = (): string[] => [
  join(PACKAGE_ROOT, 'skills'),
  resolveDataDir('skills'),
];

/** npm place les dépendances dans le paquet (installation globale) ou à côté de lui. */
export const resolveNodeModulesDir = (): string | undefined =>
  [join(PACKAGE_ROOT, 'node_modules'), dirname(PACKAGE_ROOT)].find((dir) =>
    safeExistsSync(join(dir, 'commander', 'package.json')),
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
