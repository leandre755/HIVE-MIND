import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { FinOps } from '../../../providers/activeRuntime.js';
import type { ExecutionLayer } from '../../../providers/layer0/ExecutionLayer.js';
import { ServerError } from '../../../providers/layer0/errors.js';
import { getModelConfig, ModelRegistry } from '../../../providers/layer0/ModelRegistry.js';
import type { CredentialProvider } from '../../../providers/layer1/CredentialProvider.js';
import { ModelHealthRegistry } from '../../../providers/layer1/ModelHealthRegistry.js';
import { ServiceRegistry } from '../../../providers/layer1/ServiceRegistry.js';
import { SmartLayer, type SmartExecutionRequest } from '../../../providers/layer1/SmartLayer.js';
import { SpendingControl } from '../../../providers/layer1/SpendingControl.js';
import { BudgetExceededError, throttledMaxTokens } from '../../../providers/tokenBudget.js';
import { quotaManager } from '../../../services/quotaManager.js';

type Execute = ExecutionLayer['execute'];

const LAYER0_MODELS = ModelRegistry.getInstance()
  .listModels()
  .filter((id) => {
    const { protocol_family, native_adapter } = getModelConfig(id);
    return protocol_family !== 'gemini-native' && native_adapter === undefined;
  });
const [FIRST] = LAYER0_MODELS;
const FAMILY_A = getModelConfig(FIRST).provider;
const OTHER = LAYER0_MODELS.find((id) => getModelConfig(id).provider !== FAMILY_A) ?? '';
const FAMILY_B = getModelConfig(OTHER).provider;
const MESSAGES = [{ role: 'user' as const, content: 'x'.repeat(400) }];
const REQUEST: SmartExecutionRequest = { messages: MESSAGES, candidateModels: [FIRST, OTHER] };

let lambda: number;
let isBudgetSafe: boolean;
let execute: jest.MockedFunction<Execute>;
let recordCost: jest.MockedFunction<FinOps['recordUsage']>;
let recordQuota: jest.SpiedFunction<typeof quotaManager.recordUsage>;
let health: ModelHealthRegistry;
let smart: SmartLayer;

const triedModels = (): string[] => execute.mock.calls.map(([modelId]) => modelId);

beforeEach(() => {
  lambda = 0;
  isBudgetSafe = true;
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  recordQuota = jest.spyOn(quotaManager, 'recordUsage').mockResolvedValue(undefined);
  recordCost = jest
    .fn<FinOps['recordUsage']>()
    .mockImplementation(() => ({ budgetSafe: isBudgetSafe }));
  execute = jest.fn<Execute>().mockResolvedValue({
    content: 'ok',
    usage: { prompt_tokens: 30, completion_tokens: 12 },
  });
  health = new ModelHealthRegistry({ minimum_throughput: 1, failure_ratio_threshold: 0.5 });
  const credentials = {
    getKey: async (provider: string) => ({ apiKey: 'cle', keyIndex: 2, provider }),
  } as unknown as CredentialProvider;
  const layer0 = {
    execute,
    async *executeStream(...args: Parameters<Execute>) {
      await execute(...args);
      yield { thought: 'y'.repeat(40) };
      yield { content: 'z'.repeat(40) };
      yield { done: true };
    },
  } as unknown as ExecutionLayer;
  const spending = new SpendingControl(async () => ({
    calculateLambda: () => lambda,
    recordUsage: recordCost,
  }));
  smart = new SmartLayer(health, credentials, new ServiceRegistry({}), layer0, spending);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('budget dépassé', () => {
  it('pendant l’appel : arrête la chaîne sans essayer le modèle suivant', async () => {
    isBudgetSafe = false;
    await expect(smart.execute(REQUEST)).rejects.toThrow('BUDGET_EXCEEDED');
    expect(triedModels()).toEqual([FIRST]);
    expect(recordCost).toHaveBeenCalledTimes(1);
    expect(health.isCircuitOpen(FIRST)).toBe(false);
  });

  it('avant l’appel : aucun appel réseau, en direct comme en streaming', async () => {
    lambda = 1;
    await expect(smart.execute(REQUEST)).rejects.toBeInstanceOf(BudgetExceededError);
    await expect(smart.executeStream(REQUEST)[Symbol.asyncIterator]().next()).rejects.toThrow(
      'BUDGET_EXCEEDED',
    );
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('usage enregistré', () => {
  it('reprend les jetons annoncés par le fournisseur', async () => {
    await smart.execute(REQUEST);
    expect(recordCost).toHaveBeenCalledWith(FIRST, 30, 12);
    expect(recordQuota).toHaveBeenCalledWith(FAMILY_A, FIRST, 42, 2);
  });

  it('les estime quand le fournisseur n’en annonce pas', async () => {
    execute.mockResolvedValue({ content: 'z'.repeat(40) });
    await smart.execute(REQUEST);
    expect(recordCost).toHaveBeenCalledWith(FIRST, 100, 10);
  });

  it('ne compte rien pour un échec, seulement pour le modèle qui a répondu', async () => {
    execute.mockRejectedValueOnce(new ServerError('panne', { status: 500 }));
    await smart.execute(REQUEST);
    expect(recordCost.mock.calls.map(([modelId]) => modelId)).toEqual([OTHER]);
  });

  it('en streaming, compte la réflexion et la réponse', async () => {
    const chunks = [];
    for await (const chunk of smart.executeStream(REQUEST)) chunks.push(chunk);
    expect(chunks).toHaveLength(3);
    expect(recordCost).toHaveBeenCalledWith(FIRST, 100, 20);
  });

  it('en streaming, compte ce qui a été reçu si la lecture s’arrête', async () => {
    const stream = smart.executeStream(REQUEST)[Symbol.asyncIterator]();
    await stream.next();
    await stream.return?.();
    expect(recordCost).toHaveBeenCalledWith(FIRST, 100, 10);
  });
});

describe('bridage', () => {
  const sentParams = () => execute.mock.calls[0]?.[1].params;

  it('laisse la requête intacte tant que le budget est peu entamé', async () => {
    lambda = 0.05;
    await smart.execute({ ...REQUEST, params: { maxTokens: 1000 } });
    expect(sentParams()?.maxTokens).toBe(1000);
  });

  it('réduit le plafond demandé, qu’il vienne des paramètres ou des options', async () => {
    lambda = 0.5;
    await smart.execute({ ...REQUEST, params: { maxTokens: 1000 } });
    expect(sentParams()?.maxTokens).toBe(500);
    await smart.execute(REQUEST, { effectiveMaxTokens: 600 });
    expect(execute.mock.calls[1]?.[1].params?.maxTokens).toBe(300);
    expect(execute.mock.calls[1]?.[2]?.effectiveMaxTokens).toBe(300);
  });

  it('coupe la réflexion quand il ne reste plus de place pour la réponse', async () => {
    const thinking = { mode: 'budget', budgetTokens: 1024 } as const;
    lambda = 0.5;
    await smart.execute({ ...REQUEST, params: { maxTokens: 8000, thinking } });
    await smart.execute({ ...REQUEST, params: { maxTokens: 4000, thinking } });
    const modes = execute.mock.calls.map(([, { params }]) => params?.thinking?.mode);
    expect(modes).toEqual(['budget', 'off']);
  });

  it.each([
    [undefined, 0.5, 2048],
    [300, 0.9, 200],
    [1000, 0.05, undefined],
  ])('plafond %s à λ = %s : %s', (requested, value, expected) => {
    expect(throttledMaxTokens(requested, value)).toBe(expected);
  });
});

describe('famille', () => {
  it('imposée : les autres modèles ne sont pas essayés', async () => {
    execute.mockRejectedValue(new ServerError('panne', { status: 500 }));
    const attempt = smart.execute({ ...REQUEST, requiredFamily: FAMILY_B });
    await expect(attempt).rejects.toThrow('panne');
    expect(triedModels()).toEqual([OTHER]);
  });

  it('imposée sans modèle correspondant : échec sans appel', async () => {
    const attempt = smart.execute({ ...REQUEST, requiredFamily: 'inconnue' });
    await expect(attempt).rejects.toThrow('after 0 attempts');
    expect(execute).not.toHaveBeenCalled();
  });

  it('préférée : passe en tête, les autres restent en repli', async () => {
    execute.mockRejectedValueOnce(new ServerError('panne', { status: 500 }));
    await smart.execute({ ...REQUEST, preferredFamily: FAMILY_B });
    expect(triedModels()).toEqual([OTHER, FIRST]);
  });
});
