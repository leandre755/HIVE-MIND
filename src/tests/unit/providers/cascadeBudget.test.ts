import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { FinOps } from '../../../providers/activeRuntime.js';
import type { AdapterChatResult } from '../../../providers/types.js';

const { container } = await import('../../../core/ServiceContainer.js');
const { loadAdapters, providerRouter } = await import('../../../providers/index.js');
const { BudgetExceededError } = await import('../../../providers/tokenBudget.js');
const { envResolver } = await import('../../../services/envResolver.js');
const { quotaManager } = await import('../../../services/quotaManager.js');

const FAMILIES = ['gemini', 'mistral', 'groq'];
const MESSAGES = [{ role: 'user', content: 'Bonjour' }];
const MODEL = { family: 'mistral', model: 'mistral-large-latest' };

const send = jest.fn<() => Promise<AdapterChatResult>>();
const recordCost = jest.fn<FinOps['recordUsage']>();
const engineBefore = providerRouter.chatEngine;
let lambda: number;
await loadAdapters();
const adaptersBefore = new Map(providerRouter.adapters);

beforeEach(() => {
  lambda = 0;
  providerRouter.chatEngine = 'legacy';
  providerRouter.modelFailureScore.clear();
  providerRouter.adapters = new Map(FAMILIES.map((family) => [family, { chat: send }]));
  send.mockReset().mockResolvedValue({
    content: 'fait',
    usage: { prompt_tokens: 30, completion_tokens: 12 },
  });
  recordCost.mockReset().mockReturnValue({ budgetSafe: true });
  container.register('quotaManager', quotaManager);
  container.register('runtime', {
    finOps: { calculateLambda: () => lambda, recordUsage: recordCost },
  });
  for (const level of ['log', 'warn'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
  jest
    .spyOn(envResolver, 'resolveProviderKey')
    .mockImplementation((family) => (FAMILIES.includes(family) ? 'cle' : null));
  jest.spyOn(envResolver, 'getAvailableKeysForProvider').mockReturnValue([1, 2]);
  jest.spyOn(quotaManager, 'getHealthyFamilies').mockResolvedValue(FAMILIES);
  jest.spyOn(quotaManager, 'getAvailableKeyForModel').mockResolvedValue(1);
  jest.spyOn(quotaManager, 'isModelAvailable').mockResolvedValue(true);
  jest.spyOn(quotaManager, 'recordUsage').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

afterAll(() => {
  providerRouter.adapters = adaptersBefore;
  providerRouter.chatEngine = engineBefore;
});

const REQUESTS = [
  ['sans option', () => providerRouter.chat(MESSAGES)],
  ['famille conservée', () => providerRouter.chat(MESSAGES, { family: 'gemini' })],
  ['modèle imposé', () => providerRouter.chat(MESSAGES, MODEL)],
  ['recette de service', () => providerRouter.callServiceRecipe('DREAM_SERVICE', MESSAGES)],
] as const;

describe('budget de session et cascade', () => {
  it.each(REQUESTS)('%s : déjà épuisé, aucun appel payé', async (_name, request) => {
    lambda = 1;
    await expect(request()).rejects.toBeInstanceOf(BudgetExceededError);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(REQUESTS)('%s : dépassé par l’appel, aucun autre modèle', async (_name, request) => {
    recordCost.mockReturnValue({ budgetSafe: false });
    await expect(request()).rejects.toThrow(/^BUDGET_EXCEEDED/);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('compte aussi dans le quota l’appel qui dépasse, sans accuser le modèle', async () => {
    recordCost.mockReturnValue({ budgetSafe: false });
    await expect(providerRouter.chat(MESSAGES, MODEL)).rejects.toThrow('BUDGET_EXCEEDED');
    expect(quotaManager.recordUsage).toHaveBeenCalledWith(MODEL.family, MODEL.model, 42, 1);
    expect(providerRouter.modelFailureScore.size).toBe(0);
  });

  it.each(REQUESTS)('%s : une panne ordinaire passe au modèle suivant', async (_name, request) => {
    send.mockRejectedValueOnce(new Error('panne'));
    await expect(request()).resolves.toMatchObject({ content: 'fait' });
    expect(send).toHaveBeenCalledTimes(2);
  });
});
