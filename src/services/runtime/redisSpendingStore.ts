import { ensureConnected, redis } from '../redisClient.js';
import type { SpendingStore } from './SpendingBudget.js';

export const redisSpendingStore: SpendingStore = {
  async add(key, amount, ttlSeconds) {
    await ensureConnected();
    const total = await redis.incrBy(key, amount);
    await redis.expire(key, ttlSeconds);
    return total;
  },
};
