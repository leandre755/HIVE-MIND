// tests/unit/providers/geminiUsage.test.ts
// Google nomme ses compteurs `promptTokenCount`, le routeur lit `prompt_tokens` :
// sans conversion, chaque appel Gemini est facturé 0 jeton au budget de session.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import geminiAdapter from '../../../providers/adapters/gemini.js';
import type { GeminiUsageMetadata } from '../../../providers/geminiTypes.js';
import { RuntimeFinOps } from '../../../services/runtime/RuntimeInfrastructure.js';

interface CascadeInternals {
  _invokeAdapter(context: Record<string, unknown>): Promise<{ costUsd?: number }>;
}

const MODEL = 'gemini-3.5-flash';
const MESSAGES = [{ role: 'user', content: 'Bonjour' }];
const FULL_USAGE: GeminiUsageMetadata = {
  promptTokenCount: 1000,
  candidatesTokenCount: 200,
  thoughtsTokenCount: 300,
  totalTokenCount: 1500,
};

const originalFetch = globalThis.fetch;
const originalContainer = Object.getOwnPropertyDescriptor(globalThis, 'container');

function mockGeminiResponse(usageMetadata?: GeminiUsageMetadata): void {
  const body = {
    candidates: [{ content: { parts: [{ text: 'Salut' }] }, finishReason: 'STOP' }],
    usageMetadata,
  };
  globalThis.fetch = jest
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response(JSON.stringify(body), { status: 200 }));
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  globalThis.fetch = originalFetch;
  if (originalContainer) Object.defineProperty(globalThis, 'container', originalContainer);
  else Reflect.deleteProperty(globalThis, 'container');
});

describe('adaptateur gemini — comptage des jetons', () => {
  async function usageFor(usageMetadata?: GeminiUsageMetadata) {
    mockGeminiResponse(usageMetadata);
    const result = await geminiAdapter.chat(MESSAGES, { model: MODEL, apiKey: 'test-key' });
    return result.usage;
  }

  it('compte les jetons de raisonnement dans la sortie', async () => {
    expect(await usageFor(FULL_USAGE)).toEqual({
      prompt_tokens: 1000,
      completion_tokens: 500,
      total_tokens: 1500,
    });
  });

  it('traite les compteurs omis comme nuls et reconstitue le total', async () => {
    expect(await usageFor({ promptTokenCount: 12, thoughtsTokenCount: 8 })).toEqual({
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
    });
  });

  it('laisse `usage` absent quand Google ne mesure rien', async () => {
    expect(await usageFor()).toBeUndefined();
    expect(await usageFor({})).toBeUndefined();
  });
});

describe('cascade — coût d’un appel Gemini', () => {
  it('inscrit un coût non nul aux budgets du jour et du mois', async () => {
    mockGeminiResponse(FULL_USAGE);
    const finOps = new RuntimeFinOps();
    const recordUsage = jest.spyOn(finOps, 'recordUsage');
    Object.defineProperty(globalThis, 'container', {
      value: { has: () => true, get: () => ({ finOps }) },
      configurable: true,
    });
    const { providerRouter } = await import('../../../providers/index.js');
    const recordQuota = jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue();

    const response = await (providerRouter as unknown as CascadeInternals)._invokeAdapter({
      messages: MESSAGES,
      options: {},
      family: 'gemini',
      adapter: geminiAdapter,
      model: MODEL,
      keyIndex: 1,
      quotaManager: { recordUsage: recordQuota },
    });

    expect(recordUsage).toHaveBeenCalledWith(MODEL, 1000, 500);
    expect(response.costUsd).toBeGreaterThan(0);
    expect(finOps.getSpending().day).toBeCloseTo(response.costUsd ?? 0, 9);
    expect(recordQuota).toHaveBeenCalledWith('gemini', MODEL, 1500, 1);
  });
});
