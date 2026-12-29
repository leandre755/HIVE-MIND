/** Règles de budget communes à la cascade et à `SmartLayer`. */

/** Seuil de λ (KKT) au-delà duquel `max_tokens` est bridé. */
const BUDGET_THROTTLE_LAMBDA = 0.05;
/** `max_tokens` retenu quand l'appelant n'en fournit pas. */
const DEFAULT_MAX_TOKENS = 4096;
/** Plancher de `max_tokens` sous bridage, pour garder une réponse exploitable. */
const MIN_THROTTLED_MAX_TOKENS = 200;
/** Ratio caractères → jetons utilisé quand la réponse ne porte pas d'`usage`. */
export const CHARS_PER_TOKEN = 4;

/** Le cœur reconnaît cette erreur au préfixe de son message. */
export class BudgetExceededError extends Error {
  constructor() {
    super('BUDGET_EXCEEDED: Le budget maximum de la session a été atteint. Arrêt de sécurité.');
    this.name = 'BudgetExceededError';
  }
}

/** Plafond de sortie à appliquer, ou `undefined` si le budget n'impose rien. */
export function throttledMaxTokens(
  requested: number | undefined,
  lambda: number,
): number | undefined {
  if (lambda <= BUDGET_THROTTLE_LAMBDA) return undefined;
  const base = requested || DEFAULT_MAX_TOKENS;
  const throttled = Math.max(MIN_THROTTLED_MAX_TOKENS, Math.floor(base * (1 - lambda)));
  console.log(
    `[Router:KKT] ⚠️ Budget Slack depletion detected (λ = ${lambda.toFixed(2)}). Throttling max_tokens: ${base} → ${throttled}`,
  );
  return throttled;
}

/** Estimation grossière, utilisée uniquement quand l'adapter ne renvoie pas d'`usage`. */
export function estimateTokens(messages: unknown[], responseContent: string | null): number {
  const promptChars = messages
    .map((entry) => (entry as { content?: string }).content || '')
    .join(' ').length;
  return Math.ceil((promptChars + (responseContent || '').length) / CHARS_PER_TOKEN);
}
