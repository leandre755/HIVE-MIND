import { DETECTORS, type Detector, type SensitiveKind } from './detectors.js';
import { releasedSecrets, type WrittenSecret } from './releasedSecrets.js';

export const PLACEHOLDER = /\[\[HM_(SECRET|JID|EMAIL|IBAN|CARD|PHONE)_[0-9a-f]+\]\]/g;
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

/** Ce qui relie le coffre à sa conversation. */
export interface VaultMemory {
  readonly nameOf: (value: string) => string;
  /** Jeton → valeur, pour les jetons des appels précédents. */
  readonly known: ReadonlyMap<string, string>;
}

/**
 * Correspondance valeur ↔ jeton d'un appel, jamais journalisée. Sans `memory`, les jetons sont
 * numérotés et ne valent que pour cet appel.
 */
export class SensitiveVault {
  private readonly tokenByValue = new Map<string, string>();
  private readonly valueByToken = new Map<string, string>();
  private readonly countByKind = new Map<SensitiveKind, number>();

  constructor(
    private readonly allowlist: ReadonlySet<string> = new Set(),
    private readonly memory?: VaultMemory,
  ) {
    this.recall(memory?.known ?? new Map());
  }

  /** Ajoute des jetons des appels précédents, cités en cours de session. */
  recall(known: ReadonlyMap<string, string>): void {
    for (const [token, value] of known) this.valueByToken.set(token, value);
  }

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

  /**
   * Arguments d'outil sérialisés en JSON : la valeur est échappée avant réinsertion. Un secret
   * n'est remis qu'à un outil autorisé, et reste ensuite masqué partout où il réapparaît.
   */
  restoreToolArguments(serialized: string, { withSecrets }: { withSecrets: boolean }): string {
    return serialized.replace(PLACEHOLDER, (token, kind: string) => {
      const value = this.valueByToken.get(token);
      const isSecret = kind === 'SECRET';
      if (value === undefined || (isSecret && !withSecrets)) return token;
      if (isSecret) releasedSecrets.add(value);
      return JSON.stringify(value).slice(1, -1);
    });
  }

  entries(): [token: string, value: string][] {
    return [...this.valueByToken];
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

  scrubPlain(text: string): string {
    // Un numéro se devine : un jeton écrit d'avance désignerait la donnée d'un autre.
    const neutralized = text.replace(PLACEHOLDER, (token) =>
      this.memory && this.valueByToken.has(token) ? token : token.replace('[[HM_', '[[HM-'),
    );
    const withoutReleased = releasedSecrets
      .written()
      .reduce((cleaned, found) => this.maskExact(cleaned, found), neutralized);
    return DETECTORS.reduce(
      (cleaned, detector) => this.maskKind(cleaned, detector),
      withoutReleased,
    );
  }

  /** `written` est la forme lue dans le texte ; le jeton, lui, désigne le secret tel quel. */
  private maskExact(text: string, { written, secret, isSpotted }: WrittenSecret): string {
    if (!text.includes(written)) return text;
    const [first = '', ...rest] = text.split(written);
    return rest.reduce((done, after) => {
      // Repéré avant une coupe puis collé à d'autres caractères : c'est le début d'une clé plus
      // longue, que son format reconnaîtra en entier.
      const isLongerKey = isSpotted && /^[\w-]/.test(after);
      return `${done}${isLongerKey ? written : this.tokenFor('SECRET', secret)}${after}`;
    }, first);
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
    const token = `[[HM_${kind}_${this.memory?.nameOf(value) ?? rank}]]`;
    this.countByKind.set(kind, rank);
    this.tokenByValue.set(value, token);
    this.valueByToken.set(token, value);
    return token;
  }
}
