import { ensureConnected, redis } from '../../redisClient.js';
import type { VaultStore } from './ConversationVaults.js';

/** Une clé par donnée : chacune expire seule, même dans une conversation toujours active. */
export const redisVaultStore: VaultStore = {
  async load(keys) {
    await ensureConnected();
    return Promise.all(keys.map((key) => redis.get(key)));
  },
  async save(entries, ttlSeconds) {
    await ensureConnected();
    await Promise.all(
      [...entries].map(([key, value]) => redis.set(key, value, { EX: ttlSeconds })),
    );
  },
};
