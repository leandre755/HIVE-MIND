import { safeExistsSync, safeReadFileSync } from './safeFs.js';

/** Lit un fichier JSON facultatif : objet vide s'il est absent ou s'il contient `null`. */
export function readOptionalJson<T extends object>(path: string): Partial<T> {
  if (!safeExistsSync(path)) return {};
  const text = safeReadFileSync(path, 'utf-8');
  try {
    return (JSON.parse(text) as T | null) ?? {};
  } catch {
    // Le message de JSON.parse cite le contenu du fichier, qui peut être une clé.
    throw new Error(`Fichier JSON mal écrit : ${path}`);
  }
}
