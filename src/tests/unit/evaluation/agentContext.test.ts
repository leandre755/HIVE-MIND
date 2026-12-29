import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  currentAgentContext,
  hashChatId,
  runAsAgent,
  runInNewTrace,
  type AgentContext,
} from '../../../services/evaluation/agentContext.js';

const CHAT_ID = '33612345678@s.whatsapp.net';
const nextTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function captureAfterTick(): Promise<AgentContext> {
  await nextTick();
  return currentAgentContext();
}

describe('agentContext', () => {
  const originalKey = process.env.EVALUATION_HASH_KEY;

  beforeEach(() => {
    process.env.EVALUATION_HASH_KEY = 'test-key';
  });

  afterEach(() => {
    if (originalKey === undefined) Reflect.deleteProperty(process.env, 'EVALUATION_HASH_KEY');
    else process.env.EVALUATION_HASH_KEY = originalKey;
  });

  it('désigne `system` hors de tout tour', () => {
    expect(currentAgentContext()).toMatchObject({ agent_id: 'system', chat_ref: null });
  });

  it("conserve la même trace d'un appel asynchrone à l'autre", async () => {
    const [first, second] = await runInNewTrace('hive_main', CHAT_ID, async () => [
      await captureAfterTick(),
      await captureAfterTick(),
    ]);
    expect(first).toEqual(second);
    expect(first?.agent_id).toBe('hive_main');
  });

  it('isole deux conversations simultanées', async () => {
    const [a, b] = await Promise.all([
      runInNewTrace('agent_a', 'chat_a', captureAfterTick),
      runInNewTrace('agent_b', 'chat_b', captureAfterTick),
    ]);
    expect([a.agent_id, b.agent_id]).toEqual(['agent_a', 'agent_b']);
    expect(a.trace_id).not.toBe(b.trace_id);
    expect(a.chat_ref).not.toBe(b.chat_ref);
  });

  it("change d'agent en gardant la trace et la conversation, puis revient au parent", async () => {
    await runInNewTrace('hive_main', CHAT_ID, async () => {
      const parent = currentAgentContext();
      const child = await runAsAgent('sub_agent_x', captureAfterTick);
      expect(child).toEqual({ ...parent, agent_id: 'sub_agent_x' });
      expect(currentAgentContext()).toEqual(parent);
    });
  });

  it('revient au contexte parent après une erreur', async () => {
    await runInNewTrace('hive_main', CHAT_ID, async () => {
      const failing = runAsAgent('sub_agent_x', () => Promise.reject(new Error('panne')));
      await expect(failing).rejects.toThrow('panne');
      expect(currentAgentContext().agent_id).toBe('hive_main');
    });
  });

  it('donne une trace stable à un sous-agent lancé sans parent', async () => {
    const [first, second] = await runAsAgent('sub_agent_x', async () => [
      await captureAfterTick(),
      await captureAfterTick(),
    ]);
    expect(first?.trace_id).toBe(second?.trace_id);
  });

  describe('hashChatId', () => {
    it("ne révèle pas l'identifiant et dépend de la clé", () => {
      const hash = hashChatId(CHAT_ID);
      expect(hash).toMatch(/^[0-9a-f]{64}$/);
      expect(hashChatId(CHAT_ID)).toBe(hash);
      process.env.EVALUATION_HASH_KEY = 'other-key';
      expect(hashChatId(CHAT_ID)).not.toBe(hash);
    });

    it.each(['', '  ', '""'])('renvoie null pour une clé vide (%j)', (key) => {
      process.env.EVALUATION_HASH_KEY = key;
      expect(hashChatId(CHAT_ID)).toBeNull();
    });

    it('renvoie null sans clé', () => {
      Reflect.deleteProperty(process.env, 'EVALUATION_HASH_KEY');
      expect(hashChatId(CHAT_ID)).toBeNull();
    });
  });
});
