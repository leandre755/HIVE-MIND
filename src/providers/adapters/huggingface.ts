// providers/adapters/huggingface.ts
// Adaptateur pour Hugging Face Router (surface OpenAI-compatible via le SDK officiel)

import OpenAI, { APIError } from 'openai';
import { envResolver } from '../../services/envResolver.js';

import type {
  AdapterChatOptions,
  AdapterChatResult,
  ChatMessage,
  ProviderAdapter,
  TokenUsage,
  ToolDefinition,
} from '../types.js';
import { requireModel } from '../requireModel.js';
import {
  convertMessagesForOpenAI,
  convertResponseForOpenAI,
} from '../families/protocols/messageConverter.js';

function isValidHfToken(token?: string | null): token is string {
  if (!token || typeof token !== 'string') return false;
  const trimmed = token.trim();
  return trimmed !== '' && !trimmed.startsWith('VOTRE') && !trimmed.startsWith('${');
}

/**
 * Historique au format OpenAI strict : un appel laissé par un autre fournisseur peut porter des
 * champs à lui (`thought_signature` de Gemini) qu'un fournisseur du routeur refuserait.
 */
function toWireHistory(messages: ChatMessage[]): OpenAI.ChatCompletionMessageParam[] {
  const cleaned = messages.map((message) =>
    message.tool_calls
      ? {
          ...message,
          tool_calls: message.tool_calls.map(({ id, function: fn }) => ({
            id,
            type: 'function',
            function: { name: fn.name, arguments: fn.arguments },
          })),
        }
      : message,
  );
  return convertMessagesForOpenAI(cleaned) as unknown as OpenAI.ChatCompletionMessageParam[];
}

/** Les outils du dépôt portent des champs internes (`_zodSchema`) : seul le format OpenAI part. */
function toWireTool({ function: fn }: ToolDefinition): OpenAI.ChatCompletionTool {
  const { name, description, parameters } = fn;
  return { type: 'function', function: { name, description, parameters } };
}

export class HuggingFaceAdapter {
  name = 'huggingface';

  /** `null` tant qu'aucun token exploitable n'a été trouvé (voir `_initClient`). */
  client: OpenAI | null;

  constructor() {
    this.client = null;
    this._initClient();
  }

  _initClient() {
    const token = envResolver.resolveProviderKey('huggingface');
    if (isValidHfToken(token)) {
      this.client = new OpenAI({
        baseURL: 'https://router.huggingface.co/v1',
        apiKey: token,
      });
    } else {
      this.client = null;
    }
  }

  async chat(
    messages: ChatMessage[],
    options: AdapterChatOptions = {},
  ): Promise<AdapterChatResult> {
    if (!this.client) {
      throw new Error('HuggingFace Adapter non initialisé (Token manquant)');
    }
    // La clé choisie par le routeur (rotation après un 429) prime sur celle lue au démarrage.
    const client = options.apiKey
      ? this.client.withOptions({ apiKey: options.apiKey })
      : this.client;

    try {
      const { tools } = options;
      const completion = await client.chat.completions.create(
        {
          model: requireModel(options.model, 'HuggingFace Adapter'),
          messages: toWireHistory(messages),
          ...(tools?.length ? { tools: tools.map(toWireTool), tool_choice: 'auto' as const } : {}),
          ...(typeof options.max_tokens === 'number' && { max_tokens: options.max_tokens }),
          temperature: options.temperature ?? 0.7,
        },
        { signal: options.signal },
      );

      // Sans message, lever fait passer le routeur au modèle suivant.
      const choice = completion.choices?.[0];
      if (!choice?.message) throw new Error('Hugging Face : sans réponse du modèle');
      const { content, toolCalls, reasoningContent } = convertResponseForOpenAI(completion);

      return {
        content,
        toolCalls,
        reasoningContent,
        finishReason: choice.finish_reason,
        usage: completion.usage as TokenUsage | undefined,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[HuggingFace] Error: ${message}`);
      if (error instanceof APIError && error.status === 429) {
        throw new Error('Quota Hugging Face dépassé (Rate Limit)', { cause: error });
      }
      throw error;
    }
  }
}

// Export a singleton instance (since router likely expects an object with chat method)
// OR export the Class if router does `new Adapter()`.
// Based on `loadAdapters` doing `registerAdapter(name, adapter.default)`,
// and strict usage `providerRouter.chat()` which likely calls `adapter.chat()`,
// we should export an INSTANCE.
const huggingfaceAdapter: ProviderAdapter = new HuggingFaceAdapter();

export default huggingfaceAdapter;
