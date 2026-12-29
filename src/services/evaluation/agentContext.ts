import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomUUID } from 'node:crypto';
import { stripQuotes } from '../../utils/envValue.js';

export interface AgentContext {
  /** Identifiant du blueprint ; `system` pour les services internes. */
  readonly agent_id: string;
  /** Un tour ReAct complet, sous-agents compris. */
  readonly trace_id: string;
  /** Empreinte de la conversation, jamais l'identifiant brut. */
  readonly chat_ref: string | null;
  /** Outils permis à l'agent ; absent quand ils ne sont pas connus. */
  readonly allowed_tools?: readonly string[];
}

const storage = new AsyncLocalStorage<AgentContext>();

export function currentAgentContext(): AgentContext {
  return storage.getStore() ?? { agent_id: 'system', trace_id: randomUUID(), chat_ref: null };
}

/** Ouvre une nouvelle trace : un message entrant, un tour complet. */
export function runInNewTrace<T>(
  agentId: string,
  chatId: string,
  action: () => Promise<T>,
): Promise<T> {
  const context = { agent_id: agentId, trace_id: randomUUID(), chat_ref: hashChatId(chatId) };
  return storage.run(context, action);
}

/** Change d'agent sans changer de trace : agent d'un groupe, ou sous-agent. */
export function runAsAgent<T>(
  agentId: string,
  action: () => Promise<T>,
  allowedTools?: readonly string[],
): Promise<T> {
  const context = { ...currentAgentContext(), agent_id: agentId, allowed_tools: allowedTools };
  return storage.run(context, action);
}

/**
 * HMAC et non simple hachage : un numéro de téléphone haché se retrouve par essais
 * successifs. Sans clé, aucune empreinte plutôt qu'une empreinte réversible.
 */
export function hashChatId(chatId: string): string | null {
  const key = evaluationHashKey();
  return key ? createHmac('sha256', key).update(chatId).digest('hex') : null;
}

/** Vide si la clé n'est pas fournie. */
export function evaluationHashKey(): string {
  return stripQuotes(process.env.EVALUATION_HASH_KEY ?? '');
}
