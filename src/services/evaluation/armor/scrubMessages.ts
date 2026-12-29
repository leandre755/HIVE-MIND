import type { SensitiveVault } from './SensitiveVault.js';

/**
 * Champs recopiés tels quels : identifiants qui relient un appel d'outil à son résultat,
 * signatures vérifiées par le fournisseur, médias. Tout autre texte est masqué.
 */
const UNTOUCHED_FIELDS: ReadonlySet<string> = new Set([
  'role',
  'id',
  'type',
  'tool_call_id',
  'tool_use_id',
  'thought_signature',
  'thoughtSignature',
  'signature',
  'image_url',
  'input_audio',
  'inline_data',
  'inlineData',
]);

function scrubObject(value: object, vault: SensitiveVault): object {
  return Object.fromEntries(
    Object.entries(value).map(([name, field]) => [
      name,
      UNTOUCHED_FIELDS.has(name) ? field : scrubValue(field, vault),
    ]),
  );
}

function scrubValue(value: unknown, vault: SensitiveVault): unknown {
  if (typeof value === 'string') return vault.scrub(value);
  if (typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => scrubValue(item, vault));
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    throw new TypeError('Message contenant un objet non sérialisable : masquage impossible.');
  }
  return scrubObject(value, vault);
}

/** Renvoie des copies ; l'historique de l'appelant garde ses vraies valeurs. */
export function scrubMessages<T extends object>(
  messages: readonly T[],
  vault: SensitiveVault,
): T[] {
  return messages.map((message) => scrubObject(message, vault) as T);
}
