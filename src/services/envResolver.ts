// services/envResolver.ts
// ============================================================================
// Module Unifié de Résolution des Variables d'Environnement
// ============================================================================
// Centralise TOUTE la lecture des clés de fournisseurs dans l'environnement.

import { isValidCredentialString } from '../utils/envValue.js';

/**
 * Formats lus : PROVIDER_KEY, PROVIDER_KEY_1 à PROVIDER_KEY_7 ;
 * `no_key` désactive explicitement un emplacement, un exemple non remplacé est ignoré.
 */
function getEnvVar(key: string): string | undefined {
  if (Object.hasOwn(process.env, key)) {
    const val = Reflect.get(process.env, key);
    if (typeof val === 'string') return val;
  }
  return undefined;
}

/** Noms d'usage d'un fournisseur, lus après `<FOURNISSEUR>_KEY`. */
const STANDARD_KEY_NAMES: Readonly<Record<string, string>> = { HUGGINGFACE_KEY: 'HF_TOKEN' };

function getCandidates(prefix: string, keyIndex: number | null): string[] {
  const standard = Object.hasOwn(STANDARD_KEY_NAMES, prefix)
    ? [String(Reflect.get(STANDARD_KEY_NAMES, prefix))]
    : [];
  if (keyIndex === null || keyIndex === undefined) {
    const indexed = Array.from({ length: 7 }, (_, index) => `${prefix}_${index + 1}`);
    return [prefix, ...indexed, ...standard];
  }
  if (Number(keyIndex) === 1) {
    return [`${prefix}_1`, prefix, ...standard];
  }
  return [`${prefix}_${Number(keyIndex)}`];
}

export class EnvResolver {
  /**
   * Résout une clé provider strictement depuis PROVIDER_KEY / PROVIDER_KEY_N.
   * N'utilise aucun ancien alias ; seuls les noms de `STANDARD_KEY_NAMES` s'y ajoutent.
   */
  resolveProviderKey(providerName: string, keyIndex: number | null = null): string | null {
    const prefix = `${String(providerName).toUpperCase()}_KEY`;
    const candidates = getCandidates(prefix, keyIndex);

    for (const envName of candidates) {
      const value = getEnvVar(envName);
      if (this._isUsableKey(value)) {
        return value;
      }
    }

    return null;
  }

  /**
   * Retourne les indices des clés disponibles pour un fournisseur donné
   * @param providerName - Nom du provider (ex: 'GEMINI')
   * @returns Liste des indices
   */
  getAvailableKeysForProvider(providerName: string): number[] {
    const prefix = `${providerName.toUpperCase()}_KEY`;
    const indices: number[] = [];

    for (let i = 1; i <= 7; i++) {
      const envValue = getEnvVar(`${prefix}_${i}`);
      if (this._isUsableKey(envValue)) {
        indices.push(i);
      }
    }

    if (indices.length === 0 && this.resolveProviderKey(providerName, 1)) {
      indices.push(1);
    }

    return indices;
  }

  private _isUsableKey(value: string | undefined): value is string {
    return isValidCredentialString(value) && value.trim().toLowerCase() !== 'no_key';
  }
}

// Export singleton
export const envResolver = new EnvResolver();
export default envResolver;
