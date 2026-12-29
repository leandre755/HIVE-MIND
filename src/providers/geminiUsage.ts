import type { GeminiUsageMetadata } from './geminiTypes.js';
import type { TokenUsage } from './types.js';

/**
 * Convertit le comptage de Google vers `TokenUsage`, la forme lue par le budget de session.
 *
 * Les jetons de raisonnement s'ajoutent à la sortie : Google les facture à ce tarif, mais ne les
 * inclut pas dans `candidatesTokenCount`. Un compteur nul est omis de la réponse, d'où les replis ;
 * sans aucun compteur, rien n'a été mesuré et l'usage reste absent.
 */
export function toTokenUsage(metadata: GeminiUsageMetadata | undefined): TokenUsage | undefined {
  const { promptTokenCount, candidatesTokenCount, thoughtsTokenCount, totalTokenCount } =
    metadata ?? {};
  const isMeasured = [promptTokenCount, candidatesTokenCount, thoughtsTokenCount].some(
    (count) => count !== undefined,
  );
  if (!isMeasured) return undefined;

  const promptTokens = promptTokenCount ?? 0;
  const completionTokens = (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokenCount ?? promptTokens + completionTokens,
  };
}
