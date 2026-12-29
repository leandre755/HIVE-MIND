import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { FinOps } from '../../../providers/activeRuntime.js';
import type { ChatOptions, ChatResponse } from '../../../providers/index.js';

const { container } = await import('../../../core/ServiceContainer.js');
const { loadAdapters, providerRouter } = await import('../../../providers/index.js');
const { ModelHealthRegistry } = await import('../../../providers/layer1/ModelHealthRegistry.js');
const { SmartLayer } = await import('../../../providers/layer1/SmartLayer.js');
const { envResolver } = await import('../../../services/envResolver.js');
const { quotaManager } = await import('../../../services/quotaManager.js');

type Engine = 'legacy' | 'smart';

/** Trois familles appelées par `fetch`, dont une avec son propre adaptateur (gemini). */
const FAMILIES = ['gemini', 'mistral', 'codestral'];
const MESSAGES = [
  { role: 'system', content: 'Tu es concis.' },
  { role: 'user', content: 'Bonjour' },
];
const TOOLS = [
  {
    type: 'function',
    function: { name: 'lire', description: 'Lit', parameters: { type: 'object', properties: {} } },
  },
];

const { primary = '', fallback = '' } = providerRouter.getChatCandidates('AGENTIC') ?? {};
const PRIMARY = providerRouter.parseModelString(primary) ?? { family: '', model: '' };
const FALLBACK = providerRouter.parseModelString(fallback) ?? { family: '', model: '' };
const [MISTRAL_MODEL = ''] =
  providerRouter.getFamilyConfig('mistral')?.modeles?.map((m) => m.id) ?? [];

interface SentRequest {
  model: string;
  key: string;
  body: Record<string, unknown>;
}
type Reply = (request: SentRequest) => Response | undefined;

const sent: SentRequest[] = [];
let reply: Reply;
let lambda: number;
let budgetSafe: boolean;
let blockedKeys: Set<string>;
const recordCost = jest.fn<FinOps['recordUsage']>();
const originalFetch = global.fetch;
const engineBefore = providerRouter.chatEngine;

const refuse = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message } }), { status });
const answer = (model: string) =>
  new Response(
    JSON.stringify({
      choices: [{ message: { content: `réponse de ${model}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 12, total_tokens: 42 },
      candidates: [{ content: { parts: [{ text: `réponse de ${model}` }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 12, totalTokenCount: 42 },
    }),
    { status: 200 },
  );

const fakeFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const headers = new Headers(init?.headers);
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  const model = /models\/([^:]+):/.exec(url)?.[1] ?? String(body.model);
  const key =
    headers.get('x-goog-api-key') ??
    new URL(url).searchParams.get('key') ??
    headers.get('authorization')?.replace('Bearer ', '') ??
    '';
  const request = { model, key, body };
  sent.push(request);
  return reply(request) ?? answer(model);
};

function resetState(): void {
  sent.length = 0;
  blockedKeys = new Set();
  recordCost.mockClear();
  jest.mocked(quotaManager.recordUsage).mockClear();
  jest.mocked(quotaManager.recordQuotaExceeded).mockClear();
  providerRouter.modelFailureScore.clear();
  ModelHealthRegistry.resetInstance();
  SmartLayer.resetInstance();
}

/** Tout ce qu'un moteur laisse derrière lui, sauf le texte de ses erreurs. */
async function observe(engine: Engine, options: ChatOptions) {
  resetState();
  providerRouter.chatEngine = engine;
  let response: ChatResponse | undefined;
  let error: unknown;
  try {
    response = await providerRouter.chat(MESSAGES, options);
  } catch (thrown: unknown) {
    error = thrown;
  }
  return {
    error,
    outcome: {
      response: response && {
        content: response.content,
        usage: response.usage,
        usedFamily: response.usedFamily,
        usedModel: response.usedModel,
        costUsd: response.costUsd,
      },
      hasFailed: error !== undefined,
      sent: [...sent],
      cost: [...recordCost.mock.calls],
      quota: [...jest.mocked(quotaManager.recordUsage).mock.calls],
      blocked: [...jest.mocked(quotaManager.recordQuotaExceeded).mock.calls],
    },
  };
}

/**
 * Gemini annonce ses jetons sous d'autres noms, que la cascade ignore : elle compte 0. `SmartLayer`
 * les estime. Seul ce montant est écarté de la comparaison, pour ces appels-là.
 */
function withoutGeminiTokens({ outcome }: Awaited<ReturnType<typeof observe>>) {
  return {
    ...outcome,
    cost: outcome.cost.map(([model, ...tokens]) =>
      providerRouter.parseModelString(model)?.family === 'gemini' ? [model] : [model, ...tokens],
    ),
    quota: outcome.quota.map(([family, model, tokens, key]) =>
      family === 'gemini' ? [family, model, key] : [family, model, tokens, key],
    ),
  };
}

async function expectParity(options: ChatOptions) {
  const legacy = await observe('legacy', options);
  const smart = await observe('smart', options);
  expect(withoutGeminiTokens(smart)).toEqual(withoutGeminiTokens(legacy));
  return smart.outcome;
}

beforeEach(async () => {
  await loadAdapters();
  reply = () => undefined;
  lambda = 0;
  budgetSafe = true;
  global.fetch = fakeFetch;
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
  recordCost.mockImplementation(() => ({ budgetSafe, totalCost: 0.25 }));
  container.register('quotaManager', quotaManager);
  container.register('runtime', {
    finOps: { calculateLambda: () => lambda, recordUsage: recordCost },
  });
  jest
    .spyOn(envResolver, 'getAvailableKeysForProvider')
    .mockImplementation((family) => (FAMILIES.includes(family) ? [1, 2] : []));
  jest
    .spyOn(envResolver, 'resolveProviderKey')
    .mockImplementation((family, index) =>
      FAMILIES.includes(family) ? `${family}-${index ?? 1}` : null,
    );
  jest.spyOn(quotaManager, 'getHealthyFamilies').mockResolvedValue(FAMILIES);
  jest
    .spyOn(quotaManager, 'getAvailableKeyForModel')
    .mockImplementation(
      async (model) => [1, 2].find((index) => !blockedKeys.has(`${model}#${index}`)) ?? null,
    );
  jest
    .spyOn(quotaManager, 'recordQuotaExceeded')
    .mockImplementation(async (model, _wait, index) => {
      blockedKeys.add(`${model}#${index}`);
    });
  jest.spyOn(quotaManager, 'recordUsage').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

afterAll(() => {
  providerRouter.chatEngine = engineBefore;
  ModelHealthRegistry.resetInstance();
  SmartLayer.resetInstance();
});

it('garde la cascade par défaut', () => {
  expect(engineBefore).toBe('legacy');
});

describe('mêmes scénarios, même modèle, même usage', () => {
  it('sans option : le modèle principal de la catégorie AGENTIC', async () => {
    const { response, sent: requests, quota } = await expectParity({});
    expect(response).toMatchObject({ usedModel: PRIMARY.model, costUsd: 0.25 });
    expect(requests).toHaveLength(1);
    expect(quota).toEqual([[PRIMARY.family, PRIMARY.model, 42, 1]]);
  });

  it.each(['CODING', 'FAST_CHAT', 'VISION'])('catégorie %s', async (category) => {
    const { response } = await expectParity({ category });
    expect(response?.usedModel).toBe(providerRouter.getChatCandidates(category)?.primary);
  });

  it('modèle imposé, avec outils, température et plafond : même corps de requête', async () => {
    const { sent: requests } = await expectParity({
      family: 'mistral',
      model: MISTRAL_MODEL,
      tools: TOOLS,
      tool_choice: 'auto',
      temperature: 0.1,
      max_tokens: 500,
    });
    expect(requests[0]?.body).toMatchObject({ temperature: 0.1, max_tokens: 500 });
    expect(requests[0]?.body.tools).toHaveLength(1);
  });

  it('famille conservée d’un tour à l’autre', async () => {
    const { response } = await expectParity({ family: 'gemini' });
    expect(response?.usedFamily).toBe('gemini');
  });

  it('panne du modèle principal : le modèle de secours répond', async () => {
    reply = ({ model }) => (model === PRIMARY.model ? refuse(500, 'panne') : undefined);
    const { sent: requests, cost } = await expectParity({});
    expect(requests.map(({ model }) => model)).toEqual([PRIMARY.model, FALLBACK.model]);
    expect(cost.map(([model]) => model)).toEqual([FALLBACK.model]);
  });

  it('famille imposée en panne : une autre famille répond', async () => {
    reply = ({ model }) => (model === MISTRAL_MODEL ? refuse(500, 'panne') : undefined);
    const { response } = await expectParity({ family: 'mistral', model: MISTRAL_MODEL });
    expect(response?.usedFamily).toBe('gemini');
  });

  it('clé épuisée : bloquée une minute, la clé suivante répond', async () => {
    reply = ({ key }) => (key.endsWith('-1') ? refuse(429, 'quota exceeded') : undefined);
    const { blocked, quota } = await expectParity({});
    expect(blocked).toEqual([[PRIMARY.model, 60, 1]]);
    expect(quota).toEqual([[PRIMARY.family, PRIMARY.model, 42, 2]]);
  });

  it('budget entamé : même plafond réduit', async () => {
    lambda = 0.5;
    const { sent: requests } = await expectParity({ max_tokens: 1000 });
    expect(requests[0]?.body.max_tokens).toBe(500);
  });
});

describe('moteur smart : écarts voulus avec la cascade', () => {
  it('budget dépassé : un seul appel, erreur transmise telle quelle', async () => {
    budgetSafe = false;
    const { error, outcome } = await observe('smart', { family: 'mistral', model: MISTRAL_MODEL });
    expect(String(error)).toMatch(/BudgetExceededError: BUDGET_EXCEEDED/);
    expect(outcome.sent).toHaveLength(1);
  });

  it('Gemini : les jetons sont estimés au lieu d’être comptés à zéro', async () => {
    const [[, prompt = 0, completion = 0] = []] = (await observe('smart', { family: 'gemini' }))
      .outcome.cost;
    expect(prompt).toBeGreaterThan(0);
    expect(completion).toBeGreaterThan(0);
  });

  it('demande annulée : aucun repli', async () => {
    const signal = AbortSignal.abort(new Error('annulée'));
    const options = { family: 'mistral', model: MISTRAL_MODEL, signal };
    const { outcome } = await observe('smart', options);
    expect(outcome.hasFailed).toBe(true);
    expect(outcome.sent).toEqual([]);
  });

  it('tout échoue : quatre modèles au plus, la cause est conservée', async () => {
    reply = () => refuse(400, 'requête refusée');
    const { error, outcome } = await observe('smart', {});
    expect(error).toMatchObject({
      message: expect.stringMatching(/Échec total de SmartLayer.*requête refusée/),
      cause: expect.any(Error),
    });
    expect(outcome.sent).toHaveLength(4);
  });

  it('transmet le raisonnement et les options propres à un adaptateur', async () => {
    const execute = jest.spyOn(SmartLayer.prototype, 'execute').mockResolvedValue({
      result: { content: 'ok' },
      usedModel: PRIMARY.model,
      usedProvider: PRIMARY.family,
      attemptsCount: 1,
    });
    const thinking = { mode: 'off' };
    const response_format = { type: 'json' };
    await observe('smart', { thinking, promptCaching: true, max_tokens: 900, response_format });
    const [request] = execute.mock.calls[0] ?? [];
    expect(request?.params).toEqual({ thinking, promptCaching: true, maxTokens: 900 });
    // Un `max_tokens` laissé ici remplacerait le plafond réduit par le budget.
    expect(request?.options).toEqual({ response_format });
  });

  it('identifiant que SmartLayer attribue à une autre famille : cascade', async () => {
    const execute = jest.spyOn(SmartLayer.prototype, 'execute');
    const { outcome } = await observe('smart', { family: 'mistral', model: PRIMARY.model });
    expect(execute).not.toHaveBeenCalled();
    expect(outcome.response?.usedFamily).toBe('mistral');
  });
});
