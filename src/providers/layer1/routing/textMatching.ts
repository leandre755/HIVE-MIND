/**
 * Réduit un texte à des mots sans accent ni « s » final, séparés par une espace et bordés
 * d'espaces. Le « s » tombe mot par mot, pour reconnaître « bases de données » au pluriel.
 */
export function normalizeText(raw: string): string {
  const words = raw
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== '')
    .map((word) => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word));
  return ` ${words.join(' ')} `;
}

/** Texte et termes sortent tous deux de `normalizeText`. */
export function countDistinctTerms(normalized: string, terms: readonly string[]): number {
  return terms.filter((term) => normalized.includes(term)).length;
}

const MAX_ENUMERATED_WORDS = 3;

/**
 * « coût, latence, fiabilité et maintenabilité » compte pour 4, une phrase à virgules
 * pour 0. La virgule de « 3,5 » n'énumère rien.
 */
export function countEnumeratedItems(raw: string): number {
  let longest = 0;
  for (const sentence of raw.split(/[.!?;:\n]/u)) {
    const segments = sentence.split(/,(?!\d)|\bet\b|\band\b|\bou\b|\bor\b/u);
    let current = 0;
    for (const segment of segments.slice(1)) {
      const wordCount = segment.split(/\s+/u).filter((word) => word !== '').length;
      const isItem = wordCount > 0 && wordCount <= MAX_ENUMERATED_WORDS;
      current = isItem ? current + 1 : 0;
      longest = Math.max(longest, current);
    }
  }
  return longest >= 2 ? longest + 1 : 0;
}
