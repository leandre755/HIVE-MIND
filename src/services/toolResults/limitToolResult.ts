import { maskableCut } from '../evaluation/armor/maskableCut.js';
import { isSavedResult, saveFullText } from './toolResultStore.js';

export const MAX_RESULT_CHARS = 30_000;
// La place de l'avis qui dit où lire la suite : en dessous, couper n'économise plus rien.
const MIN_RESULT_CHARS = 400;
// Appelés souvent et peu denses : une limite plus basse évite de remplir le contexte.
const TOOL_LIMITS = new Map([
  ['browser_snapshot', 12_000],
  ['grep_search', 12_000],
]);
const FILE_NOTICE_CHARS = 160;
const FULL_TEXT_REFERENCE = /Full text in <([^<>\n]+)>/g;
// Un code d'erreur ou un message court reste à côté du texte coupé.
const SHORT_FIELD_CHARS = 500;
/** Pour un résultat que le programme utilise lui-même, sans le montrer à un modèle. */
export const NO_RESULT_LIMIT = Infinity;

type Fields = Record<string, unknown>;
type Cut = (text: string, limit: number) => string;

/** Part de chaque résultat quand le modèle demande plusieurs outils dans la même réponse. */
export function resultLimitPerCall(historyLimit: number, callCount: number): number {
  const share = Math.floor(historyLimit / Math.max(1, callCount));
  return Math.min(MAX_RESULT_CHARS, Math.max(MIN_RESULT_CHARS, share));
}

/**
 * Indique où relire un résultat retiré de l'historique. S'il avait déjà été coupé, son premier
 * fichier est plus complet. Une page web peut contenir la même phrase : le fichier doit exister ici.
 */
export function referenceOriginalText(toolName: string, text: string): string {
  const paths = [...text.matchAll(FULL_TEXT_REFERENCE)].map(([, path]) => path);
  return describePath(paths.find(isSavedResult) ?? saveFullText(toolName, text));
}

function describePath(path: string | null): string {
  return path
    ? `Full text in <${path}>: read part of it with read_file (start_line, end_line) or search it with grep_search`
    : 'The full text could not be saved: run a narrower request to see the rest';
}

/** Garde le début et la fin : une erreur se trouve souvent dans les dernières lignes. */
function cutMiddle(toolName: string, text: string, limit: number): string {
  const reference = describePath(saveFullText(toolName, text));
  const describeCut = (count: number) =>
    `\n\n... [${count} characters truncated. ${reference}] ...\n\n`;
  const room = Math.max(0, limit - describeCut(text.length).length);
  const cut = maskableCut(text);
  const headEnd = cut.headEnd(Math.ceil(room / 2));
  const tailStart = cut.tailStart(text.length - Math.floor(room / 2));
  const shortened = `${text.slice(0, headEnd)}${describeCut(tailStart - headEnd)}${text.slice(tailStart)}`;
  cut.rememberLost(shortened);
  return shortened;
}

/** Le fichier lu existe déjà : on s'arrête à une ligne entière et on dit où reprendre. */
function cutFile(args: Fields, text: string, limit: number): string {
  const { offset, start_line: startLine } = args;
  let firstLine = 1;
  if (typeof offset === 'number') firstLine = Math.max(0, offset) + 1;
  else if (typeof startLine === 'number') firstLine = Math.max(1, startLine);

  const room = Math.max(0, limit - FILE_NOTICE_CHARS);
  const cut = maskableCut(text);
  let end = text.lastIndexOf('\n', cut.headEnd(room));
  // Une valeur sur plusieurs lignes, comme une clé privée : on s'arrête à la ligne d'avant.
  while (end > 0 && cut.headEnd(end) < end) end = text.lastIndexOf('\n', cut.headEnd(end));
  if (end <= 0) {
    const shown = text.slice(0, cut.headEnd(room));
    cut.rememberLost(shown);
    return `${shown}\n\n... [Line ${firstLine} is too long to be shown whole. Read the rest with execute_bash_command, for example with cut -c]`;
  }
  const head = text.slice(0, end);
  cut.rememberLost(head);
  const nextLine = firstLine + head.split('\n').length;
  return `${head}\n\n... [Truncated to keep the result short. Continue with read_file and start_line ${nextLine}]`;
}

/** Coupe le plus long texte d'un objet et garde le reste, comme le code de sortie d'une commande. */
function cutLongestField(fields: Fields, limit: number, cut: Cut): Fields | null {
  const [key, text] = Object.entries(fields)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .reduce((longest, entry) => (entry[1].length > longest[1].length ? entry : longest), ['', '']);
  const serializedText = JSON.stringify(text).length;
  const room = limit - (JSON.stringify(fields).length - serializedText);
  if (room < limit / 2) return null;
  // Dans le JSON, un retour à la ligne ou un guillemet compte pour deux caractères.
  const rawRoom = Math.floor((room * text.length) / serializedText);
  return { ...fields, [key]: cut(text, rawRoom) };
}

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Seule règle de taille pour les résultats d'outils lus par un modèle. Le texte complet reste
 * accessible dans un fichier.
 */
export function limitToolResult(
  toolName: string,
  result: unknown,
  requestedLimit: number = MAX_RESULT_CHARS,
  args: Fields = {},
): unknown {
  if (requestedLimit === NO_RESULT_LIMIT) return result;
  const limit = Math.min(requestedLimit, TOOL_LIMITS.get(toolName) ?? MAX_RESULT_CHARS);
  const hasModelOutput = isFields(result) && result.llmOutput !== undefined;
  const shown = hasModelOutput ? result.llmOutput : result;
  const serialized = typeof shown === 'string' ? shown : JSON.stringify(shown);
  if (serialized === undefined || serialized.length <= limit) return result;

  const cut: Cut = (text, room) =>
    toolName === 'read_file' ? cutFile(args, text, room) : cutMiddle(toolName, text, room);

  if (typeof shown === 'string') {
    return hasModelOutput ? { ...result, llmOutput: cut(shown, limit) } : cut(shown, limit);
  }
  const shortened = isFields(shown) ? cutLongestField(shown, limit, cut) : null;
  if (shortened) return hasModelOutput ? { ...result, llmOutput: shortened } : shortened;

  // Aucun texte ne domine : le JSON est enregistré sur plusieurs lignes, pour être lu par parties.
  const llmOutput = cutMiddle(toolName, JSON.stringify(shown, null, 2), limit);
  if (hasModelOutput) return { ...result, llmOutput };
  if (!isFields(result)) return llmOutput;
  const shortFields = Object.entries(result).filter(
    ([, value]) => (JSON.stringify(value) ?? '').length <= SHORT_FIELD_CHARS,
  );
  return { ...Object.fromEntries(shortFields), llmOutput };
}
