import { describeError, isErrorDebugEnabled } from './errorMessages.js';

const LEVELS = ['error', 'warn', 'log', 'info'] as const;
const DEBUG_HINT = 'ℹ️ Détails techniques : relancez avec HIVE_DEBUG=1.';

type ConsoleMethod = (...args: unknown[]) => void;

/** Forme des erreurs que Supabase renvoie comme de simples objets. */
function isSupabaseError(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  return ['message', 'code', 'details', 'hint'].every((field) => field in value);
}

/**
 * Remplace, à l'affichage, les objets d'erreur par une explication lisible.
 * Un seul point de passage couvre tout le programme, dépendances comprises.
 * @returns fonction qui remet la console d'origine
 */
export function installReadableConsole(): () => void {
  let hintShown = false;
  const originals = LEVELS.map((level) => ({
    level,
    method: Reflect.get(console, level) as ConsoleMethod,
  }));

  for (const { level, method } of originals) {
    const reportsFailure = level === 'error' || level === 'warn';
    const simplify = (arg: unknown, index: number): unknown => {
      const isDetail = reportsFailure && index > 0 && typeof arg === 'string';
      return isDetail || arg instanceof Error || isSupabaseError(arg) ? describeError(arg) : arg;
    };
    const print: ConsoleMethod = (...args) => {
      if (isErrorDebugEnabled()) {
        method.apply(console, args);
        return;
      }
      const readable = args.map(simplify);
      method.apply(console, readable);
      const isSimplified = readable.some((arg, index) => arg !== args.at(index));
      if (isSimplified && !hintShown) {
        hintShown = true;
        method.call(console, DEBUG_HINT);
      }
    };
    Reflect.set(console, level, print);
  }

  return () => {
    for (const { level, method } of originals) Reflect.set(console, level, method);
  };
}
