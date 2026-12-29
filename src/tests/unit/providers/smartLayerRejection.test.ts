import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ExecutionLayer } from '../../../providers/layer0/ExecutionLayer.js';
import { getModelConfig, ModelRegistry } from '../../../providers/layer0/ModelRegistry.js';
import type { CredentialProvider } from '../../../providers/layer1/CredentialProvider.js';
import { ModelHealthRegistry } from '../../../providers/layer1/ModelHealthRegistry.js';
import { ServiceRegistry } from '../../../providers/layer1/ServiceRegistry.js';
import { SmartLayer, type SmartExecutionRequest } from '../../../providers/layer1/SmartLayer.js';
import type { SpendingControl } from '../../../providers/layer1/SpendingControl.js';
import { BudgetExceededError } from '../../../providers/tokenBudget.js';
import type { AdapterChatResult } from '../../../providers/types.js';

type Execute = ExecutionLayer['execute'];

const [FIRST, SECOND, THIRD] = ModelRegistry.getInstance()
  .listModels()
  .filter((id) => {
    const { protocol_family, native_adapter } = getModelConfig(id);
    return protocol_family !== 'gemini-native' && native_adapter === undefined;
  });
const REQUEST: SmartExecutionRequest = {
  messages: [{ role: 'user', content: 'Lis le fichier' }],
  tools: [{ function: { name: 'lire' } }],
  candidateModels: [FIRST, SECOND, THIRD],
};
const calling = (name: string, args: string): AdapterChatResult => ({
  content: null,
  toolCalls: [{ id: '1', type: 'function', function: { name, arguments: args } }],
});
const CUT_OFF = calling('lire', '{"path":"a');
const INVENTED = calling('inventer', '{}');
const EMPTY: AdapterChatResult = { content: '' };
const GOOD = calling('lire', '{"path":"a"}');

describe('réponses inutilisables dans SmartLayer', () => {
  const execute = jest.fn<Execute>();
  const record = jest.fn<SpendingControl['record']>();
  const getKey = jest.fn<CredentialProvider['getKey']>();
  const recordQuotaExceeded = jest.fn<CredentialProvider['recordQuotaExceeded']>();
  let warn: jest.SpiedFunction<typeof console.warn>;
  let health: ModelHealthRegistry;
  let smart: SmartLayer;

  const triedModels = (): string[] => execute.mock.calls.map(([modelId]) => modelId);

  beforeEach(() => {
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    execute.mockReset().mockResolvedValue(GOOD);
    record.mockReset().mockResolvedValue({ isWithinBudget: true, costUsd: 0.5 });
    getKey
      .mockReset()
      .mockImplementation(async (provider) => ({ apiKey: 'cle', keyIndex: 1, provider }));
    recordQuotaExceeded.mockReset().mockResolvedValue(undefined);
    // Un seul échec compté suffirait à ouvrir le circuit.
    health = new ModelHealthRegistry({ minimum_throughput: 1, failure_ratio_threshold: 0.1 });
    smart = new SmartLayer(
      health,
      { getKey, recordQuotaExceeded } as unknown as CredentialProvider,
      new ServiceRegistry({ service_recipes: {} }),
      { execute } as unknown as ExecutionLayer,
      { authorize: async () => undefined, record } as unknown as SpendingControl,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('sert la première réponse correcte, sans rien ajouter', async () => {
    const execution = await smart.execute(REQUEST);
    expect(execution).toMatchObject({ result: GOOD, usedModel: FIRST, costUsd: 0.5 });
    expect(execution.rejectedFor).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['un JSON invalide', CUT_OFF, 'invalid_tool_json'],
    ['un outil inconnu', INVENTED, 'unknown_tool'],
    ['une réponse vide', EMPTY, 'empty_response'],
  ])('%s : candidat suivant, circuit et clé inchangés', async (_case, defective, defect) => {
    execute.mockResolvedValueOnce(defective);
    expect(await smart.execute(REQUEST)).toMatchObject({
      result: GOOD,
      usedModel: SECOND,
      attemptsCount: 2,
      rejectedFor: [defect],
    });
    expect(triedModels()).toEqual([FIRST, SECOND]);
    expect(health.isCircuitOpen(FIRST)).toBe(false);
    expect(recordQuotaExceeded).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(`[SmartLayer] ${FIRST} rejected: ${defect}`);
  });

  it('compte le coût de la réponse écartée', async () => {
    execute.mockResolvedValueOnce(CUT_OFF);
    expect((await smart.execute(REQUEST)).costUsd).toBe(1);
    expect(record.mock.calls.map(([{ modelId }]) => modelId)).toEqual([FIRST, SECOND]);
  });

  it.each([
    ['du premier manque', undefined, 0.5],
    ['du second manque', 0.5, undefined],
  ])('garde le seul coût connu quand celui %s', async (_case, first, second) => {
    execute.mockResolvedValueOnce(CUT_OFF);
    record.mockResolvedValueOnce({ isWithinBudget: true, costUsd: first });
    record.mockResolvedValueOnce({ isWithinBudget: true, costUsd: second });
    expect((await smart.execute(REQUEST)).costUsd).toBe(0.5);
  });

  it('si aucun modèle ne fait mieux, rend le meilleur appel plutôt qu’une erreur', async () => {
    execute.mockResolvedValueOnce(EMPTY).mockResolvedValueOnce(CUT_OFF);
    execute.mockResolvedValueOnce(INVENTED);
    expect(await smart.execute(REQUEST)).toMatchObject({
      result: CUT_OFF,
      usedModel: SECOND,
      attemptsCount: 3,
      costUsd: 1.5,
      rejectedFor: ['empty_response', 'invalid_tool_json', 'unknown_tool'],
    });
  });

  it('rend aussi la réponse écartée quand les modèles suivants sont en panne', async () => {
    execute.mockResolvedValueOnce(INVENTED).mockRejectedValue(new Error('panne'));
    const { result, usedModel } = await smart.execute(REQUEST);
    expect({ result, usedModel }).toEqual({ result: INVENTED, usedModel: FIRST });
  });

  it('un budget dépassé par la réponse écartée arrête la chaîne', async () => {
    execute.mockResolvedValue(CUT_OFF);
    record.mockResolvedValue({ isWithinBudget: false });
    await expect(smart.execute(REQUEST)).rejects.toBeInstanceOf(BudgetExceededError);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
