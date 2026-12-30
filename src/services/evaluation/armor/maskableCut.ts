/**
 * Le masquage, fait à l'envoi, lit un texte entier : une valeur coupée en deux, séparée du nom
 * qui la trahit ou réécrite ne serait plus reconnue. Masquage éteint, rien ne change.
 */
import { evaluationSettings } from '../evaluationSettings.js';
import { releasedSecrets, writtenForms } from './releasedSecrets.js';
import { SensitiveVault } from './SensitiveVault.js';

/**
 * Un mot de passe d'URL trop court pour être retenu par sa valeur : la coupe ne le sépare pas
 * non plus de « ://compte: ».
 */
const SHORT_URL_PASSWORD = /:\/\/[^\s:@/]{0,60}:[^\s:@/]{3,7}@/g;

export interface MaskableCut {
  /** Fin du début gardé, à `position` au plus. */
  readonly headEnd: (position: number) => number;
  /** Début de la fin gardée, à `position` au plus tôt. */
  readonly tailStart: (position: number) => number;
  /** À appeler avec le texte raccourci, une fois écrit. */
  readonly rememberLost: (shortened: string) => void;
}

/** Ce que le masquage aurait fait d'un texte envoyé entier. */
interface Scan {
  readonly masked: string;
  readonly entries: readonly [token: string, value: string][];
}

const isMasking = (): boolean => evaluationSettings().mode !== 'off';
const newVault = (): SensitiveVault => new SensitiveVault(new Set(evaluationSettings().allowlist));

function scan(source: string): Scan {
  const vault = newVault();
  const masked = vault.scrub(source);
  return { masked, entries: vault.entries() };
}

const isShownIn = (text: string, value: string): boolean =>
  writtenForms(value).some((form) => text.includes(form));

const secretsOf = ({ entries }: Scan): string[] =>
  entries.filter(([token]) => token.startsWith('[[HM_SECRET_')).map(([, value]) => value);

/**
 * Retient les secrets que `written` laisserait passer alors que leur source les masquait. Ce qui
 * partait déjà en clair n'est pas retenu : un identifiant de code pris pour un secret serait
 * sinon masqué partout.
 */
function rememberShown(scans: readonly Scan[], written: string, isEmbedded = false): void {
  if (scans.every((found) => secretsOf(found).length === 0)) return;
  const vault = newVault();
  // Un JSON inséré dans une phrase perd son conteneur JSON : le masquage passera par `scrubPlain`.
  const sent = isEmbedded ? vault.scrubPlain(written) : vault.scrub(written);
  for (const found of scans) {
    for (const secret of secretsOf(found)) {
      if (isShownIn(sent, secret) && !isShownIn(found.masked, secret)) {
        releasedSecrets.remember(secret);
      }
    }
  }
}

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value !== 'object' || value === null) return [];
  return Object.values(value).flatMap(stringsIn);
}

/**
 * Retient les secrets que le masquage reconnaît dans `source` et ne reconnaîtrait plus dans
 * `written`, sa version raccourcie ou réécrite. Un objet est lu en JSON, où le nom d'un champ
 * trahit sa valeur, puis texte par texte.
 */
export function rememberLost(source: unknown, written: string, isEmbedded = false): void {
  if (!isMasking()) return;
  const texts = stringsIn(source);
  if (typeof source !== 'string') texts.push(JSON.stringify(source) ?? '');
  rememberShown(texts.map(scan), written, isEmbedded);
}

/** Sort d'une paire de surrogates si la coupe tombait au milieu d'un emoji. */
function wholeCharacterIndex(text: string, index: number, isForward: boolean): number {
  const previous = text.charCodeAt(index - 1);
  const isHighSurrogate = previous >= 0xd800 && previous <= 0xdbff;
  if (!isHighSurrogate) return index;
  return isForward ? index + 1 : index - 1;
}

/** Le premier début et la dernière fin des occurrences que la position traverse. */
function spanAcross(text: string, form: string, position: number) {
  const from = Math.max(0, position - form.length + 1);
  const excerpt = text.slice(from, position + form.length - 1);
  const first = excerpt.indexOf(form);
  if (first === -1) return undefined;
  return { start: from + first, end: from + excerpt.lastIndexOf(form) + form.length };
}

/**
 * Sort la position des données qu'elle traverse, vers le début ou vers la fin. Elle ne change de
 * place que dans ce sens : la boucle se termine.
 */
function moveOut(
  text: string,
  blocks: readonly string[],
  position: number,
  isForward: boolean,
): number {
  // Au bord du texte ou au-delà, rien n'est coupé.
  if (position <= 0 || position >= text.length) return position;
  let moved = position;
  for (let isMoving = true; isMoving;) {
    isMoving = false;
    for (const block of blocks) {
      const across = spanAcross(text, block, moved);
      if (!across) continue;
      moved = isForward ? across.end : across.start;
      isMoving = true;
    }
  }
  return wholeCharacterIndex(text, moved, isForward);
}

/** Les morceaux du texte qu'aucune coupe ne doit traverser. */
function unsplittable(text: string, { entries }: Scan): string[] {
  const values = entries.flatMap(([, value]) => writtenForms(value));
  return [...new Set([...values, ...(text.match(SHORT_URL_PASSWORD) ?? [])])];
}

export function maskableCut(text: string): MaskableCut {
  const found = isMasking() ? scan(text) : undefined;
  const blocks = found ? unsplittable(text, found) : [];
  return {
    headEnd: (position) => moveOut(text, blocks, position, false),
    tailStart: (position) => moveOut(text, blocks, position, true),
    rememberLost: (shortened) => {
      if (found) rememberShown([found], shortened);
    },
  };
}

/** Les `length` premiers caractères au plus, pour un texte que le modèle lira. */
export function keptHead(text: string, length: number): string {
  if (length >= text.length) return text;
  const cut = maskableCut(text);
  const head = text.slice(0, cut.headEnd(length));
  cut.rememberLost(head);
  return head;
}

/** Les `length` derniers caractères au plus, pour un texte que le modèle lira. */
export function keptTail(text: string, length: number): string {
  if (length >= text.length) return text;
  const cut = maskableCut(text);
  const tail = text.slice(cut.tailStart(text.length - length));
  cut.rememberLost(tail);
  return tail;
}

/** Le début d'une valeur écrite en JSON dans un prompt. */
export function keptSerialized(value: unknown, length: number): string {
  const text = JSON.stringify(value) ?? '';
  const head = text.slice(0, maskableCut(text).headEnd(length));
  rememberLost(value, head, true);
  return head;
}
