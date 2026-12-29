import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { adapterRegistry } from '../../../providers/adapters/registry.js';
import { loadAdapters, providerRouter } from '../../../providers/index.js';
import type { ExecutionLayer } from '../../../providers/layer0/ExecutionLayer.js';
import { ModelRegistry } from '../../../providers/layer0/ModelRegistry.js';
import type { CredentialProvider } from '../../../providers/layer1/CredentialProvider.js';
import { ModelHealthRegistry } from '../../../providers/layer1/ModelHealthRegistry.js';
import { ServiceRegistry } from '../../../providers/layer1/ServiceRegistry.js';
import { SmartLayer, type SmartExecutionRequest } from '../../../providers/layer1/SmartLayer.js';

interface RawConfig {
  familles: Record<string, { modeles?: { id: string }[] }>;
}

const registry = ModelRegistry.getInstance();
const { familles } = registry.getRawConfig() as unknown as RawConfig;
const ALL_IDS = [
  ...new Set(Object.values(familles).flatMap(({ modeles = [] }) => modeles.map(({ id }) => id))),
];
const NATIVE = ['groq', 'cohere', 'cloudflare', 'huggingface'] as const;

const fetchMock = jest.fn<typeof fetch>();

function smartLayer(executionLayer: Partial<ExecutionLayer> = {}): SmartLayer {
  const credentials = {
    getKey: async (provider: string) => ({ apiKey: 'compte:jeton', keyIndex: 1, provider }),
    recordQuotaExceeded: async () => undefined,
  } as unknown as CredentialProvider;
  return new SmartLayer(
    new ModelHealthRegistry(),
    credentials,
    new ServiceRegistry({}),
    executionLayer as ExecutionLayer,
  );
}

function requestFor(modelId: string): SmartExecutionRequest {
  return {
    messages: [{ role: 'user', content: 'test' }],
    candidateModels: [modelId],
    params: { temperature: 0.2, maxTokens: 50 },
  };
}

function firstModelOf(family: string): string {
  const id = ALL_IDS.find((modelId) => registry.getModelConfig(modelId).provider === family);
  if (id === undefined) throw new Error(`aucun modèle pour ${family}`);
  return id;
}

beforeAll(async () => {
  await loadAdapters();
});

afterEach(() => {
  jest.restoreAllMocks();
  fetchMock.mockReset();
});

describe('parité avec la cascade', () => {
  it('connaît tous les identifiants de la configuration', () => {
    expect(ALL_IDS.length).toBeGreaterThan(100);
    expect(registry.listModels().sort()).toEqual([...ALL_IDS].sort());
  });

  it('donne à chacun le même fournisseur et le même adaptateur dédié', () => {
    const differences = ALL_IDS.filter((id) => {
      const { provider, native_adapter } = registry.getModelConfig(id);
      const family = providerRouter.parseModelString(id)?.family;
      if (provider !== family) return true;
      const dedicated = native_adapter && Reflect.get(adapterRegistry, native_adapter);
      return Boolean(dedicated) && dedicated !== providerRouter.adapters.get(family);
    });
    expect(differences).toEqual([]);
  });

  it('ne laisse aucun adaptateur du registre sans voie d’appel', () => {
    const spokenByLayer0 = ['openai', 'anthropic', 'gemini'];
    const config = {
      familles: Object.fromEntries(
        Object.keys(adapterRegistry).map((name) => [name, { modeles: [{ id: `modele-${name}` }] }]),
      ),
    };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const isolated = new ModelRegistry(config);
    for (const name of Object.keys(adapterRegistry)) {
      const expected = spokenByLayer0.includes(name) ? undefined : name;
      expect(isolated.getModelConfig(`modele-${name}`).native_adapter).toBe(expected);
    }
  });
});

describe('identifiant présent dans plusieurs familles', () => {
  const family = { protocol_family: 'openai-compatible', modeles: [{ id: 'double' }] };

  it.each([
    [['b', 'a'], 'b'],
    [['inconnue', 'c'], 'c'],
    [undefined, 'a'],
  ])('priorité %j : %s', (familles_prioritaires, expected) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const isolated = new ModelRegistry({
      reglages_generaux: { familles_prioritaires },
      familles: { a: family, b: family, c: family },
    });
    expect(isolated.getModelConfig('double').provider).toBe(expected);
  });
});

describe('appel des adaptateurs dédiés', () => {
  it('nomme l’adaptateur manquant au lieu d’appeler une mauvaise adresse', async () => {
    const modelId = firstModelOf('groq');
    const resolved = registry.getModelConfig(modelId);
    jest
      .spyOn(registry, 'getModelConfig')
      .mockReturnValue({ ...resolved, native_adapter: 'inconnu' });
    const execute = jest.fn<ExecutionLayer['execute']>();
    await expect(smartLayer({ execute }).execute(requestFor(modelId))).rejects.toThrow(
      'no adapter registered for "inconnu"',
    );
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(NATIVE)(
    '%s reçoit modèle, clé et paramètres, sans passer par Layer 0',
    async (family) => {
      const modelId = firstModelOf(family);
      const adapter = Reflect.get(adapterRegistry, family) as (typeof adapterRegistry)['groq'];
      const chat = jest.spyOn(adapter, 'chat').mockResolvedValue({ content: 'ok' });
      const execute = jest.fn<ExecutionLayer['execute']>();

      const { usedProvider } = await smartLayer({ execute }).execute(requestFor(modelId));

      expect(usedProvider).toBe(family);
      expect(execute).not.toHaveBeenCalled();
      expect(chat.mock.calls[0]?.[1]).toMatchObject({
        model: modelId,
        apiKey: 'compte:jeton',
        temperature: 0.2,
        max_tokens: 50,
      });
    },
  );

  it('en streaming, rend la réponse en un seul fragment', async () => {
    jest.spyOn(adapterRegistry.cohere, 'chat').mockResolvedValue({ content: 'ok' });
    const chunks = [];
    for await (const chunk of smartLayer().executeStream(requestFor(firstModelOf('cohere')))) {
      chunks.push(chunk);
    }
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toMatchObject({ content: 'ok', done: true, usedProvider: 'cohere' });
  });

  it.each(['groq', 'cohere', 'cloudflare'])(
    '%s interrompt sa requête sur annulation',
    async (family) => {
      jest.spyOn(globalThis, 'fetch').mockImplementation(fetchMock);
      const controller = new AbortController();
      fetchMock.mockImplementation(
        async (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            controller.abort(new Error('annulé par l’appelant'));
          }),
      );
      const attempt = smartLayer().execute(requestFor(firstModelOf(family)), {
        signal: controller.signal,
      });
      await expect(attempt).rejects.toThrow('annulé par l’appelant');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );
});
