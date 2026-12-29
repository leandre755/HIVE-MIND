type Message = Record<string, unknown>;

const MIN_CHARS = 25_000;
// Tient dans la plus petite fenêtre connue (32 000 jetons) : le modèle qui répondra n'est pas
// toujours le dernier utilisé.
const MAX_CHARS = 100_000;
const CHARS_PER_TOKEN = 4;
const RECENT_MESSAGES = 2;

/**
 * Taille d'historique au-delà de laquelle les anciens résultats d'outils sont coupés : la moitié
 * de la fenêtre du modèle, plafonnée pour borner le coût de chaque appel. Un modèle à la fenêtre
 * inconnue peut être très petit : il garde le minimum.
 */
export function historyCharLimit(windowTokens = 0): number {
  const halfWindow = (windowTokens * CHARS_PER_TOKEN) / 2;
  return Math.min(MAX_CHARS, Math.max(MIN_CHARS, halfWindow));
}

export interface CompactionSplit {
  /** Messages remplacés par le résumé. */
  readonly compressed: Message[];
  /** Messages gardés tels quels après le prompt système. */
  readonly kept: Message[];
}

/**
 * Sépare l'historique avant compression. Un résultat d'outil reste avec l'appel qui l'a demandé,
 * et la demande en cours est gardée mot pour mot.
 */
export function splitForCompaction(history: Message[], request?: unknown): CompactionSplit {
  let recentStart = Math.max(1, history.length - RECENT_MESSAGES);
  while (recentStart > 1 && history.at(recentStart)?.role === 'tool') recentStart--;

  const requestIndex = history
    .map(({ role, content }) => role === 'user' && content === request)
    .lastIndexOf(true);
  const isKept = (index: number) => index >= recentStart || index === requestIndex;

  return {
    compressed: history.filter((_, index) => index > 0 && !isKept(index)),
    kept: history.filter((_, index) => index > 0 && isKept(index)),
  };
}
