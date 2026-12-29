import { DETECTORS, type Detector, type SensitiveKind } from './detectors.js';

const PLACEHOLDER = /\[\[HM_(SECRET|JID|EMAIL|IBAN|CARD|PHONE)_\d+\]\]/g;
const JSON_LITERAL = /"(?:[^"\\]|\\.)*"\s*:?|-?\d[\d.eE+-]*|\}/g;
const GROUP_SEPARATOR = /[ \u00a0\u202f.-]/;
/** Un numéro de téléphone compte au moins 9 chiffres. */
const SHORTEST_CONFIRMED = 9;

/** Au-delà de 8 Mo, une seule chaîne JSON épuise la pile du moteur d'expressions régulières. */
const LARGEST_JSON = 4_000_000;

function isJsonContainer(text: string): boolean {
  if (text.length > LARGEST_JSON || !/^\s*[[{]/.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Un motif large avale parfois le groupe suivant : « 4111 1111 1111 1111 12/27 ».
 * Renvoie le plus long début valide, coupé entre deux groupes.
 */
function findConfirmed(match: string, confirm: Detector['confirm']): string | undefined {
  if (!confirm) return match;
  let end = match.length;
  while (end >= SHORTEST_CONFIRMED) {
    const candidate = match.slice(0, end);
    if (!GROUP_SEPARATOR.test(candidate.charAt(end - 1)) && confirm(candidate)) return candidate;
    end -= 1;
    while (end > 0 && !GROUP_SEPARATOR.test(match.charAt(end))) end -= 1;
  }
  return undefined;
}

/**
 * Correspondance valeur ↔ jeton d'UN appel. Vit en mémoire le temps de l'appel :
 * jamais journalisée, jamais persistée, jamais partagée entre deux appels.
 */
export class SensitiveVault {
  private readonly tokenByValue = new Map<string, string>();
  private readonly valueByToken = new Map<string, string>();
  private readonly countByKind = new Map<SensitiveKind, number>();

  constructor(private readonly allowlist: ReadonlySet<string> = new Set()) {}

  /**
   * Un JSON est masqué valeur par valeur : il reste lisible par les adapters, et le coffre
   * garde la vraie valeur, pas sa forme échappée. Un nom vaut pour toute la liste qu'il
   * annonce, jusqu'au nom suivant ou à la fin de l'objet.
   */
  scrub(text: string): string {
    if (!isJsonContainer(text)) return this.scrubPlain(text);
    let name = '';
    return text.replace(JSON_LITERAL, (literal) => {
      if (literal === '}') {
        name = '';
        return literal;
      }
      const isName = literal.endsWith(':');
      const end = literal.lastIndexOf('"') + 1;
      const value = end > 0 ? (JSON.parse(literal.slice(0, end)) as string) : literal;
      const cleaned = isName ? this.scrubPlain(value) : this.scrubNamed(name, value);
      if (isName) name = value;
      if (cleaned === value) return literal;
      return JSON.stringify(cleaned) + (end > 0 ? literal.slice(end) : '');
    });
  }

  /**
   * Jetons sans numéro, pour un texte à vectoriser : la même phrase garde le même vecteur, quel
   * que soit le rang de la donnée. Rien n'est réinséré, un vecteur ne contient pas de texte.
   */
  scrubByKind(text: string): string {
    return this.scrub(text).replace(PLACEHOLDER, '[[HM_$1]]');
  }

  /** Texte destiné à un humain : un secret n'y est jamais réinséré. */
  restoreText(text: string): string {
    return text.replace(PLACEHOLDER, (token, kind: string) =>
      kind === 'SECRET' ? token : (this.valueByToken.get(token) ?? token),
    );
  }

  /** Arguments d'outil sérialisés en JSON : la valeur est échappée avant réinsertion. */
  restoreToolArguments(serialized: string): string {
    return serialized.replace(PLACEHOLDER, (token) => {
      const value = this.valueByToken.get(token);
      return value === undefined ? token : JSON.stringify(value).slice(1, -1);
    });
  }

  /** Seule information auditable : combien, de quel type. */
  counts(): Record<string, number> {
    return Object.fromEntries(this.countByKind);
  }

  /** `{"api_key":"…"}` : le nom seul révèle une clé sans préfixe. */
  private scrubNamed(name: string, value: string): string {
    const prefix = `${name}:`;
    const cleaned = this.scrubPlain(prefix + value);
    return cleaned.startsWith(prefix) ? cleaned.slice(prefix.length) : this.scrubPlain(value);
  }

  private scrubPlain(text: string): string {
    // Un jeton écrit d'avance dans un message désignerait la donnée d'un autre.
    const neutralized = text.replaceAll('[[HM_', '[[HM-');
    return DETECTORS.reduce((cleaned, detector) => this.maskKind(cleaned, detector), neutralized);
  }

  private maskKind(text: string, { kind, pattern, confirm }: Detector): string {
    // Le motif est partagé entre tous les coffres : il repart toujours du début.
    pattern.lastIndex = 0;
    let masked = '';
    let copiedUpTo = 0;
    for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
      const value = findConfirmed(found[0], confirm);
      if (value === undefined) {
        // La donnée peut commencer au groupe suivant : « ref 12 4111 1111… ».
        const nextGroup = found[0].search(GROUP_SEPARATOR);
        if (nextGroup > 0) pattern.lastIndex = found.index + nextGroup;
        continue;
      }
      pattern.lastIndex = found.index + value.length;
      if (this.allowlist.has(value)) continue;
      masked += text.slice(copiedUpTo, found.index) + this.tokenFor(kind, value);
      copiedUpTo = pattern.lastIndex;
    }
    return masked + text.slice(copiedUpTo);
  }

  private tokenFor(kind: SensitiveKind, value: string): string {
    const known = this.tokenByValue.get(value);
    if (known !== undefined) return known;
    const rank = (this.countByKind.get(kind) ?? 0) + 1;
    const token = `[[HM_${kind}_${rank}]]`;
    this.countByKind.set(kind, rank);
    this.tokenByValue.set(value, token);
    this.valueByToken.set(token, value);
    return token;
  }
}
