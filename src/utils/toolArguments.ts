type Fields = Record<string, unknown>;

export type ParsedArguments =
  { readonly value: Fields; readonly error?: undefined } | { readonly error: string };

interface Schema {
  readonly type?: unknown;
  readonly properties?: Fields;
  readonly items?: unknown;
}

const CODE_FENCE = '```';
/**
 * Champs dont le nombre a perdu son écriture d'origine, par objet : `2.0` devient 2 et `1e3`
 * devient 1000. En faire un texte changerait une version ou un identifiant sans prévenir.
 */
const reformattedNumbers = new WeakMap<object, Set<string>>();

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordReformattedNumber(
  this: object,
  key: string,
  value: unknown,
  // Absent des types de TypeScript, présent dans toutes les versions de Node acceptées.
  context?: { readonly source?: string },
): unknown {
  if (typeof value === 'number' && context?.source !== String(value)) {
    const keys = reformattedNumbers.get(this) ?? new Set();
    reformattedNumbers.set(this, keys.add(key));
  }
  return value;
}

function tryParse(text: string): { value: unknown } | null {
  try {
    return { value: JSON.parse(text, recordReformattedNumber) };
  } catch {
    return null;
  }
}

/** Contenu d'un bloc ```json : certains modèles en entourent leurs arguments. */
function withoutCodeFence(text: string): string {
  const firstLineEnd = text.indexOf('\n');
  const opening = text.slice(0, Math.max(0, firstLineEnd)).trim();
  const isFenced = opening === CODE_FENCE || opening === `${CODE_FENCE}json`;
  if (!isFenced || !text.endsWith(CODE_FENCE)) return text;
  return text.slice(firstLineEnd, -CODE_FENCE.length);
}

/** Suit un texte JSON caractère par caractère, pour distinguer le contenu des textes du reste. */
class JsonRepairer {
  private readonly output: string[] = [];
  private depth = 0;
  private isInString = false;
  private isEscaped = false;

  read(char: string): void {
    if (this.isInString) this.readInString(char);
    else this.readOutside(char);
  }

  get fixed(): string {
    return this.output.join('');
  }

  get isComplete(): boolean {
    return !this.isInString && this.depth <= 0;
  }

  private readInString(char: string): void {
    // Après un `\\`, on ne sait pas si le retour à la ligne fait partie du texte : il est laissé tel quel.
    const isRawControl = char < ' ' && !this.isEscaped;
    this.output.push(isRawControl ? JSON.stringify(char).slice(1, -1) : char);
    if (this.isEscaped) this.isEscaped = false;
    else if (char === '\\') this.isEscaped = true;
    else if (char === '"') this.isInString = false;
  }

  private readOutside(char: string): void {
    if (char === '"') this.isInString = true;
    else if (char === '{' || char === '[') this.depth++;
    else if (char === '}' || char === ']') {
      this.depth--;
      this.dropTrailingComma();
    }
    this.output.push(char);
  }

  private dropTrailingComma(): void {
    let last = this.output.length - 1;
    while (last >= 0 && this.output.at(last)?.trim() === '') last--;
    if (this.output.at(last) === ',') this.output.splice(last, 1);
  }
}

/**
 * Corrige deux fautes sans ambiguïté : un retour à la ligne brut dans un texte et une virgule
 * avant une fermeture. Un JSON interrompu n'est jamais complété : il manquerait une partie du
 * contenu à écrire.
 */
function repairJson(text: string): JsonRepairer {
  const repairer = new JsonRepairer();
  for (const char of text) repairer.read(char);
  return repairer;
}

/** Lit les arguments écrits par le modèle, en corrigeant les seules fautes sans ambiguïté. */
export function readToolArguments(rawArguments: string): ParsedArguments {
  const text = rawArguments.trim();
  if (text === '') return { value: {} };

  const unfenced = withoutCodeFence(text);
  let parsed = tryParse(unfenced);
  let isComplete = true;
  if (!parsed) {
    const repair = repairJson(unfenced);
    parsed = tryParse(repair.fixed);
    ({ isComplete } = repair);
  }
  // Objet encodé deux fois : "{\"path\":\"a\"}"
  if (typeof parsed?.value === 'string') parsed = tryParse(parsed.value) ?? parsed;

  if (parsed && isFields(parsed.value)) return { value: parsed.value };
  if (parsed) {
    return { error: `Expected a JSON object, received ${describeValue(parsed.value)}.` };
  }
  return {
    error: isComplete
      ? 'Failed to parse JSON. Expected a JSON object such as {"name": "value"}, with double quotes and escaped special characters.'
      : `Failed to parse JSON: it stops before its end, after ${text.length} characters. It was probably cut off: send less content at once, in several calls.`,
  };
}

function repairText(text: string, type: unknown): unknown {
  const trimmed = text.trim();
  if (type === 'number' || type === 'integer') {
    const number = tryParse(trimmed)?.value;
    // Au-delà, JavaScript arrondit : un identifiant changerait sans prévenir.
    const isExact = typeof number === 'number' && Math.abs(number) <= Number.MAX_SAFE_INTEGER;
    return isExact ? number : text;
  }
  if (type === 'boolean' && /^(true|false)$/i.test(trimmed)) {
    return trimmed.toLowerCase() === 'true';
  }
  if (type === 'array' || type === 'object') {
    const value = tryParse(trimmed)?.value;
    if (type === 'array' ? Array.isArray(value) : isFields(value)) return value;
  }
  return text;
}

/** Corrige le type d'une valeur quand une seule lecture est possible : `"5"` pour un entier. */
export function repairValue(value: unknown, schema: unknown): unknown {
  if (!isFields(schema)) return value;
  const { type, properties, items } = schema as Schema;
  if (type === 'string' && Number.isSafeInteger(value)) return String(value);

  const repaired = typeof value === 'string' ? repairText(value, type) : value;
  if (typeof repaired !== 'object' || repaired === null) return repaired;
  const reformatted = reformattedNumbers.get(repaired);
  const repairItem = (key: string, item: unknown, itemSchema: unknown): unknown =>
    reformatted?.has(key) ? item : repairValue(item, itemSchema);

  if (Array.isArray(repaired)) {
    return repaired.map((item, index) => repairItem(String(index), item, items));
  }
  const schemas = new Map(Object.entries(properties ?? {}));
  return Object.fromEntries(
    Object.entries(repaired).map(([key, item]) => [key, repairItem(key, item, schemas.get(key))]),
  );
}

const MAX_SHOWN_CHARS = 60;

/** Décrit une valeur reçue, pour que le modèle voie son erreur. */
export function describeValue(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (Array.isArray(value)) return `an array of ${value.length} item(s)`;
  if (typeof value === 'object') return 'an object';
  const text = JSON.stringify(value);
  const shown = text.length > MAX_SHOWN_CHARS ? `${text.slice(0, MAX_SHOWN_CHARS)}…` : text;
  return `${typeof value} ${shown}`;
}
