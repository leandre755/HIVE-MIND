/** Passage de `ProviderRouter` à `SmartLayer` : traduit la demande, puis la réponse. */

import type { GenerationParams, ThinkingParams } from './GenerationParams.js';
import { ModelRegistry } from './layer0/ModelRegistry.js';
import {
  SmartLayer,
  type SmartExecutionOptions,
  type SmartExecutionRequest,
} from './layer1/SmartLayer.js';
import type { AdapterChatResult, ChatMessage, ToolDefinition } from './types.js';

/** Partie des options de `chat()` que `SmartLayer` reçoit sous un autre nom. */
interface SmartChatOptions {
  category?: string;
  temperature?: number;
  max_tokens?: number;
  thinking?: ThinkingParams;
  promptCaching?: boolean;
  tools?: ToolDefinition[];
  tool_choice?: string;
  signal?: AbortSignal;
}

export interface SmartChatResponse extends AdapterChatResult {
  usedFamily: string;
  usedModel: string;
  costUsd?: number;
  rejectedFor?: readonly string[];
}

/**
 * Options qui ne vont pas telles quelles à l'adaptateur : déjà traduites, ou utiles au seul
 * routeur. Laisser passer `max_tokens` remplacerait le plafond bridé par le budget.
 */
const TRANSLATED_OPTIONS: ReadonlySet<string> = new Set([
  'category',
  'temperature',
  'max_tokens',
  'thinking',
  'promptCaching',
  'tools',
  'tool_choice',
  'signal',
  'family',
  'model',
  'fallbackFamily',
  'fallbackModel',
  'isServiceRecipe',
  'isFallback',
]);

/**
 * Un identifiant présent dans plusieurs familles n'est connu de `SmartLayer` que sous la première :
 * il appellerait un autre fournisseur que celui demandé.
 */
export function isServedBySmartLayer(model: string, family: string): boolean {
  const registry = ModelRegistry.getInstance();
  return registry.hasModel(model) && registry.getModelConfig(model).provider === family;
}

export async function chatThroughSmartLayer(
  messages: unknown[],
  options: Record<string, unknown>,
  candidateModels: readonly string[],
): Promise<SmartChatResponse> {
  const { request, limits } = toSmartRequest(messages, options, candidateModels);
  const execution = await SmartLayer.getInstance().execute(request, limits);
  return {
    ...execution.result,
    usedFamily: execution.usedProvider,
    usedModel: execution.usedModel,
    costUsd: execution.costUsd,
    rejectedFor: execution.rejectedFor,
  };
}

function toSmartRequest(
  messages: unknown[],
  options: Record<string, unknown>,
  candidateModels: readonly string[],
): { request: SmartExecutionRequest; limits: SmartExecutionOptions } {
  const { category, temperature, max_tokens, thinking, promptCaching, ...known } =
    options as SmartChatOptions;
  const params: GenerationParams = {
    ...(temperature !== undefined && { temperature }),
    ...(max_tokens !== undefined && { maxTokens: max_tokens }),
    ...(thinking !== undefined && { thinking }),
    ...(promptCaching !== undefined && { promptCaching }),
  };
  return {
    request: {
      messages: messages as ChatMessage[],
      candidateModels,
      // Sans nom, `SmartLayer` prendrait la recette EXECUTOR et sa température.
      serviceOrCategory: category || 'AGENTIC',
      params,
      tools: known.tools,
      tool_choice: known.tool_choice,
      options: Object.fromEntries(
        Object.entries(options).filter(([name]) => !TRANSLATED_OPTIONS.has(name)),
      ),
    },
    limits: { signal: known.signal },
  };
}
