import { extractErrorMessage } from '../../../utils/errorMessages.js';
import { currentAgentContext, evaluationHashKey } from '../agentContext.js';
import type { EvaluationSettings } from '../evaluationSettings.js';
import { conversationCipher, type ConversationCipher } from './conversationCipher.js';
import { redisVaultStore } from './redisVaultStore.js';
import { PLACEHOLDER, SensitiveVault } from './SensitiveVault.js';

const SECONDS_PER_DAY = 86_400;
const DEFAULT_TTL_DAYS = 7;
/** Au-delà, l'appel part sans attendre : un stockage lent ne doit pas bloquer la conversation. */
const STORE_TIMEOUT_MS = 2000;

/** Ne reçoit que des valeurs chiffrées. */
export interface VaultStore {
  load(keys: readonly string[]): Promise<(string | null)[]>;
  save(entries: ReadonlyMap<string, string>, ttlSeconds: number): Promise<void>;
}

export interface OpenVault {
  readonly vault: SensitiveVault;
  /** Conserve les données de l'appel. Ne lève jamais. */
  readonly keep: () => Promise<void>;
}

/** Pour une session qui dure : de nouveaux textes y arrivent après l'ouverture du coffre. */
export interface SessionVault extends OpenVault {
  /** Relit les jetons cités dans un texte reçu en cours de session. Ne lève jamais. */
  readonly recall: (content: unknown) => Promise<void>;
}

const keepNothing = (): Promise<void> => Promise.resolve();

async function withinTimeout<T>(action: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('stockage trop lent')), STORE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([action, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Coffre d'une conversation : un jeton y désigne toujours la même donnée, d'un appel à l'autre et
 * après un redémarrage. Sans conversation ou sans clé, le coffre ne vit que le temps de l'appel.
 */
export class ConversationVaults {
  constructor(private readonly store: VaultStore) {}

  async open(messages: readonly unknown[], settings: EvaluationSettings): Promise<SessionVault> {
    const allowlist = new Set(settings.allowlist);
    const { chat_ref: chatRef } = currentAgentContext();
    const masterKey = evaluationHashKey();
    if (!chatRef || !masterKey) {
      return { vault: new SensitiveVault(allowlist), keep: keepNothing, recall: keepNothing };
    }

    const cipher = conversationCipher(masterKey, chatRef);
    const keyOf = (token: string): string => `vault:${chatRef}:${token}`;
    const known = await this.load(messages, cipher, keyOf);
    const vault = new SensitiveVault(allowlist, { nameOf: cipher.nameOf, known });
    const ttlSeconds = (settings.placeholder_ttl_days ?? DEFAULT_TTL_DAYS) * SECONDS_PER_DAY;
    return {
      vault,
      keep: () => this.save(vault, cipher, keyOf, ttlSeconds),
      recall: async (content) => vault.recall(await this.load([content], cipher, keyOf)),
    };
  }

  /** Seuls les jetons cités dans les messages sont relus : le modèle n'en connaît pas d'autres. */
  private async load(
    messages: readonly unknown[],
    cipher: ConversationCipher,
    keyOf: (token: string) => string,
  ): Promise<Map<string, string>> {
    const known = new Map<string, string>();
    try {
      const tokens = [...new Set(JSON.stringify(messages).match(PLACEHOLDER))];
      if (tokens.length === 0) return known;
      const sealed = await withinTimeout(this.store.load(tokens.map(keyOf)));
      tokens.forEach((token, index) => {
        const value = sealed.at(index);
        if (value) known.set(token, cipher.unseal(token, value));
      });
    } catch (error: unknown) {
      console.error(`[Model Armor] Jetons non relus : ${extractErrorMessage(error)}`);
    }
    return known;
  }

  private async save(
    vault: SensitiveVault,
    cipher: ConversationCipher,
    keyOf: (token: string) => string,
    ttlSeconds: number,
  ): Promise<void> {
    const entries = new Map(
      vault.entries().map(([token, value]) => [keyOf(token), cipher.seal(token, value)]),
    );
    if (entries.size === 0) return;
    try {
      await withinTimeout(this.store.save(entries, ttlSeconds));
    } catch (error: unknown) {
      console.error(`[Model Armor] Jetons non conservés : ${extractErrorMessage(error)}`);
    }
  }
}

export const conversationVaults = new ConversationVaults(redisVaultStore);
