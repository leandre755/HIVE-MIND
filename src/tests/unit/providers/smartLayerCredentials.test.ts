import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ExecutionLayer } from '../../../providers/layer0/ExecutionLayer.js';
import { RateLimitError, ServerError } from '../../../providers/layer0/errors.js';
import { getModelConfig, ModelRegistry } from '../../../providers/layer0/ModelRegistry.js';
import { CredentialProvider } from '../../../providers/layer1/CredentialProvider.js';
import { ModelHealthRegistry } from '../../../providers/layer1/ModelHealthRegistry.js';
import { isRateLimit, waitSecondsOf } from '../../../providers/layer1/rateLimit.js';
import { ServiceRegistry } from '../../../providers/layer1/ServiceRegistry.js';
import { SmartLayer, type SmartExecutionRequest } from '../../../providers/layer1/SmartLayer.js';
import { envResolver } from '../../../services/envResolver.js';
import { quotaManager } from '../../../services/quotaManager.js';

type Execute = ExecutionLayer['execute'];

const [FIRST, SECOND] = ModelRegistry.getInstance()
  .listModels()
  .filter((id) => getModelConfig(id).protocol_family !== 'gemini-native');
const REQUEST: SmartExecutionRequest = {
  messages: [{ role: 'user', content: 'test' }],
  candidateModels: [FIRST, SECOND],
};
const KEYS = [1, 2, 3];

let blocked: Set<string>;
let execute: jest.MockedFunction<Execute>;
let block: jest.SpiedFunction<typeof quotaManager.recordQuotaExceeded>;
let health: ModelHealthRegistry;
let smart: SmartLayer;

/** Modèle et clé de chaque appel réseau, dans l'ordre. */
const calls = (): string[] =>
  execute.mock.calls.map(([modelId, , opts]) => `${modelId} ${opts?.apiKey}`);

const keyOf = (opts: Parameters<Execute>[2]): string => opts?.apiKey ?? '';

beforeEach(() => {
  blocked = new Set();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(envResolver, 'getAvailableKeysForProvider').mockReturnValue(KEYS);
  jest
    .spyOn(envResolver, 'resolveProviderKey')
    .mockImplementation((_provider, index) => `cle-${index}`);
  jest
    .spyOn(quotaManager, 'getAvailableKeyForModel')
    .mockImplementation(
      async (modelId) => KEYS.find((key) => !blocked.has(`${modelId} ${key}`)) ?? null,
    );
  block = jest
    .spyOn(quotaManager, 'recordQuotaExceeded')
    .mockImplementation(async (modelId, _seconds, key) => {
      blocked.add(`${modelId} ${key}`);
    });
  execute = jest.fn<Execute>().mockResolvedValue({ content: 'ok' });
  health = new ModelHealthRegistry({ minimum_throughput: 1, failure_ratio_threshold: 0.5 });
  smart = new SmartLayer(health, new CredentialProvider(), new ServiceRegistry({}), {
    execute,
    async *executeStream(...args: Parameters<Execute>) {
      const { content } = await execute(...args);
      yield { content: content ?? undefined, done: true };
    },
  } as unknown as ExecutionLayer);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('quota refusé', () => {
  it('ne donne aucune clé et n’émet aucun appel réseau', async () => {
    jest.spyOn(quotaManager, 'getAvailableKeyForModel').mockResolvedValue(null);
    await expect(smart.execute(REQUEST)).rejects.toThrow('after 0 attempts');
    expect(execute).not.toHaveBeenCalled();
  });

  it('refuse aussi quand le quota est illisible', async () => {
    jest.spyOn(quotaManager, 'getAvailableKeyForModel').mockRejectedValue(new Error('Redis'));
    expect(await new CredentialProvider().getKey('famille', FIRST)).toBeNull();
  });

  it('sans modèle, continue de tourner sur les clés disponibles', async () => {
    const provider = new CredentialProvider();
    const indices = [];
    for (let turn = 0; turn < 4; turn += 1) {
      indices.push((await provider.getKey('famille'))?.keyIndex);
    }
    expect(indices).toEqual([1, 2, 3, 1]);
  });
});

describe('429', () => {
  it('bloque la clé pour la durée annoncée, puis essaie la suivante', async () => {
    execute.mockRejectedValueOnce(
      new RateLimitError('trop', { status: 429, retryAfterMs: 90_500 }),
    );
    const { usedModel, attemptsCount } = await smart.execute(REQUEST);
    expect(calls()).toEqual([`${FIRST} cle-1`, `${FIRST} cle-2`]);
    expect(block).toHaveBeenCalledWith(FIRST, 91, 1);
    expect({ usedModel, attemptsCount }).toEqual({ usedModel: FIRST, attemptsCount: 1 });
  });

  it('passe au modèle suivant quand toutes les clés sont épuisées, même à un seul essai de reste', async () => {
    execute.mockImplementation(async (modelId) => {
      if (modelId === FIRST) throw new RateLimitError('trop');
      return { content: 'ok' };
    });
    const { usedModel, attemptsCount } = await smart.execute(REQUEST, { maxAttempts: 2 });
    expect(calls()).toEqual([...KEYS.map((key) => `${FIRST} cle-${key}`), `${SECOND} cle-1`]);
    expect({ usedModel, attemptsCount }).toEqual({ usedModel: SECOND, attemptsCount: 2 });
  });

  it('ne compte pas comme une panne du modèle, contrairement à une erreur serveur', async () => {
    execute.mockRejectedValue(new RateLimitError('trop'));
    await expect(smart.execute(REQUEST)).rejects.toThrow('trop');
    expect(health.isCircuitOpen(FIRST)).toBe(false);

    blocked.clear();
    execute.mockClear().mockRejectedValue(new ServerError('panne', { status: 500 }));
    await expect(smart.execute(REQUEST)).rejects.toThrow('panne');
    expect(calls()).toEqual([`${FIRST} cle-1`, `${SECOND} cle-1`]);
    expect(health.isCircuitOpen(FIRST)).toBe(true);
  });

  it('s’arrête si le blocage n’a pas pu être enregistré', async () => {
    block.mockResolvedValue(undefined);
    execute.mockRejectedValue(new RateLimitError('trop'));
    await expect(smart.execute(REQUEST)).rejects.toThrow('trop');
    expect(calls()).toEqual([`${FIRST} cle-1`, `${SECOND} cle-1`]);
  });

  it('change aussi de clé en streaming, avant le premier fragment', async () => {
    execute.mockImplementation(async (_model, _request, opts) => {
      if (keyOf(opts) === 'cle-1') throw new Error('Quota exceeded. Please retry in 12.3s.');
      return { content: 'ok' };
    });
    const contents = [];
    for await (const chunk of smart.executeStream(REQUEST)) contents.push(chunk.content);
    expect(contents).toEqual(['ok']);
    expect(calls()).toEqual([`${FIRST} cle-1`, `${FIRST} cle-2`]);
    expect(block).toHaveBeenCalledWith(FIRST, 13, 1);
  });

  it('un appel annulé n’essaie pas d’autre clé', async () => {
    const controller = new AbortController();
    execute.mockImplementation(async () => {
      controller.abort();
      throw new RateLimitError('trop');
    });
    const attempt = smart.execute(REQUEST, { signal: controller.signal });
    await expect(attempt).rejects.toThrow('trop');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(block).not.toHaveBeenCalled();
  });
});

describe('lecture des erreurs', () => {
  it.each([
    ['Erreur Groq (429)', true],
    ['You exceeded your current quota', true],
    ['Rate limit reached for model', true],
    ['RESOURCE_EXHAUSTED', true],
    ['Failed to generate content', false],
    ['context limit is 4290 tokens', false],
  ])('« %s » : limite de débit %s', (message, expected) => {
    expect(isRateLimit(new Error(message))).toBe(expected);
  });

  it('se fie au type quand il est connu', () => {
    expect(isRateLimit(new ServerError('quota service down', { status: 500 }))).toBe(false);
    expect(isRateLimit('429')).toBe(false);
  });

  it.each([
    [new RateLimitError('x', { retryAfterMs: 0 }), 1],
    [new RateLimitError('Please try again in 7m12.5s'), 433],
    [new Error('retry after 30 s'), 30],
    [new Error('try again in 2m'), 120],
    [new Error('quota atteint'), 60],
    [new Error('retry in 500ms'), 60],
    [new Error('retry in 1.2.3s'), 60],
  ])('attente de « %s » : %i s', (error, seconds) => {
    expect(waitSecondsOf(error)).toBe(seconds);
  });
});
