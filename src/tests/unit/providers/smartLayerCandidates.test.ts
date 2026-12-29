import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ExecutionLayer } from '../../../providers/layer0/ExecutionLayer.js';
import type { CredentialProvider } from '../../../providers/layer1/CredentialProvider.js';
import {
  ModelHealthRegistry,
  type CircuitThresholds,
} from '../../../providers/layer1/ModelHealthRegistry.js';
import { ServiceRegistry } from '../../../providers/layer1/ServiceRegistry.js';
import {
  SmartLayer,
  type SmartExecutionOptions,
  type SmartExecutionRequest,
} from '../../../providers/layer1/SmartLayer.js';
import { getModelConfig, ModelRegistry } from '../../../providers/layer0/ModelRegistry.js';

type Execute = ExecutionLayer['execute'];

/** Modèles réels du fichier de configuration, hors Gemini qui passe par son adaptateur. */
const MODELS = ModelRegistry.getInstance()
  .listModels()
  .filter((id) => getModelConfig(id).protocol_family !== 'gemini-native')
  .slice(0, 6);
const [FIRST, SECOND, THIRD] = MODELS;
const MESSAGES = [{ role: 'user', content: 'test' }] as SmartExecutionRequest['messages'];
const START = 1_000_000;

let now = START;
let health: ModelHealthRegistry;
let execute: jest.MockedFunction<Execute>;

const layer = (reliability: Record<string, number> = {}): SmartLayer => {
  const services = new ServiceRegistry({
    reliability_defaults: reliability,
    service_recipes: { TEST: { model: SECOND, fallback: FIRST, temperature: 0.3 } },
  });
  const credentials: Partial<CredentialProvider> = {
    getKey: async (provider) => ({ apiKey: 'cle-de-test', keyIndex: 1, provider }),
    recordQuotaExceeded: async () => undefined,
  };
  return new SmartLayer(health, credentials as CredentialProvider, services, {
    execute,
    async *executeStream(...args: Parameters<Execute>) {
      const result = await execute(...args);
      yield { content: result.content ?? undefined, done: true };
    },
  } as unknown as ExecutionLayer);
};

const calledModels = (): string[] => execute.mock.calls.map(([modelId]) => modelId);
const run = (
  changes: Partial<SmartExecutionRequest> = {},
  options?: SmartExecutionOptions,
  reliability?: Record<string, number>,
) =>
  layer(reliability).execute(
    { messages: MESSAGES, serviceOrCategory: 'TEST', ...changes },
    options,
  );

beforeEach(() => {
  now = START;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  health = new ModelHealthRegistry({ minimum_throughput: 100, failure_ratio_threshold: 1 });
  execute = jest.fn<Execute>().mockResolvedValue({ content: 'ok' });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('candidateModels', () => {
  it('garde l’ordre demandé, même si un modèle jamais mesuré ou plus rapide suit', async () => {
    health.recordSuccess(FIRST, 9_000);
    health.recordSuccess(SECOND, 10);
    execute.mockRejectedValueOnce(new Error('panne'));
    const { usedModel, attemptsCount } = await run({ candidateModels: [FIRST, SECOND, THIRD] });
    expect(calledModels()).toEqual([FIRST, SECOND]);
    expect({ usedModel, attemptsCount }).toEqual({ usedModel: SECOND, attemptsCount: 2 });
  });

  it('sans liste, trie toujours la recette par santé', async () => {
    health.recordSuccess(SECOND, 9_000);
    health.recordSuccess(FIRST, 10);
    expect((await run()).usedModel).toBe(FIRST);
  });

  it('n’essaie pas deux fois le même modèle', async () => {
    execute.mockRejectedValue(new Error('panne'));
    await expect(run({ candidateModels: [FIRST, FIRST, SECOND] })).rejects.toThrow('panne');
    expect(calledModels()).toEqual([FIRST, SECOND]);
  });

  it('une liste vide échoue, sans retomber en silence sur la recette', async () => {
    await expect(run({ candidateModels: [] })).rejects.toThrow('after 0 attempts');
    expect(execute).not.toHaveBeenCalled();
  });

  it('vaut aussi pour le streaming', async () => {
    execute.mockRejectedValueOnce(new Error('panne'));
    const request = { messages: MESSAGES, candidateModels: [THIRD, FIRST] };
    const used = [];
    for await (const chunk of layer().executeStream(request)) used.push(chunk.usedModel);
    expect(used).toEqual([FIRST]);
    expect(calledModels()).toEqual([THIRD, FIRST]);
  });
});

describe('limites de la recette', () => {
  it.each([
    ['celle du fichier', undefined, 2],
    ['une valeur plus stricte de l’appelant', 1, 1],
    ['jamais une valeur plus large', 5, 2],
  ])('nombre d’essais : %s', async (_case, maxAttempts, expected) => {
    execute.mockRejectedValue(new Error('panne'));
    const attempt = run({ candidateModels: MODELS }, { maxAttempts }, { max_attempts: 2 });
    await expect(attempt).rejects.toThrow('panne');
    expect(execute).toHaveBeenCalledTimes(expected);
  });

  it('arrête les essais au délai global et borne le dernier au temps restant', async () => {
    execute.mockImplementation(async () => {
      now += 600;
      throw new Error('panne');
    });
    const limits = { deadline_ms: 1_000, per_attempt_timeout_ms: 700 };
    await expect(run({ candidateModels: MODELS }, undefined, limits)).rejects.toThrow('panne');
    expect(execute.mock.calls.map(([, , opts]) => opts?.timeoutMs)).toEqual([700, 400]);
  });
});

describe('température de la recette', () => {
  const thinking = { mode: 'effort', effort: 'low' } as const;

  it.each([
    ['sert de valeur par défaut', undefined, { temperature: 0.3 }],
    ['s’ajoute aux autres paramètres', { maxTokens: 50 }, { maxTokens: 50, temperature: 0.3 }],
    ['cède devant celle de l’appelant, même nulle', { temperature: 0 }, { temperature: 0 }],
    ['n’est pas ajoutée quand la réflexion est active', { thinking }, { thinking }],
  ])('%s', async (_case, params, expected) => {
    await run({ params });
    expect(execute.mock.calls[0]?.[1].params).toEqual(expected);
  });
});

describe('seuils du circuit', () => {
  const failuresToOpen = (registry: ModelHealthRegistry): number => {
    for (let count = 1; count <= 20; count += 1) {
      registry.recordFailure('modele-fictif', new Error('panne'), 'famille-fictive');
      if (registry.isCircuitOpen('modele-fictif')) return count;
    }
    return Number.POSITIVE_INFINITY;
  };

  it('viennent de services_config.json, trois appels par défaut', () => {
    expect(failuresToOpen(new ModelHealthRegistry())).toBe(3);
  });

  it('suivent la valeur configurée', () => {
    const thresholds: CircuitThresholds = { minimum_throughput: 7, failure_ratio_threshold: 0.5 };
    expect(failuresToOpen(new ModelHealthRegistry(thresholds))).toBe(7);
  });
});
