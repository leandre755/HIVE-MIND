import { safeExistsSync, safeReadFileSync } from './safeFs.js';

/** Lit un fichier JSON facultatif : objet vide s'il est absent ou s'il contient `null`. */
export function readOptionalJson<T extends object>(path: string): Partial<T> {
  if (!safeExistsSync(path)) return {};
  return (JSON.parse(safeReadFileSync(path, 'utf-8')) as T | null) ?? {};
}
