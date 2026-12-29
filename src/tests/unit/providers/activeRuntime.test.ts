import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { FinOps } from '../../../providers/activeRuntime.js';

type Chat = (messages: unknown[], options: { max_tokens?: number }) => Promise<unknown>;

interface CascadeInternals {
  _invokeAdapter(context: Record<string, unknown>): Promise<unknown>;
}

interface FakeContainer {
  has(name: string): boolean;
  get(name: string): unknown;
}

const RUNTIME = { finOps: { calculateLambda: () => 0, recordUsage: () => ({ budgetSafe: true }) } };
const original = Object.getOwnPropertyDescriptor(globalThis, 'container');

function installContainer(container: FakeContainer): void {
  Object.defineProperty(globalThis, 'container', { value: container, configurable: true });
}

describe('getRuntime', () => {
  let getRuntime: () => Promise<{ finOps: FinOps }>;

  beforeEach(async () => {
    // Le module garde l'instance trouvée : chaque test repart d'un module neuf.
    jest.resetModules();
    ({ getRuntime } = await import('../../../providers/activeRuntime.js'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (original) Object.defineProperty(globalThis, 'container', original);
    else Reflect.deleteProperty(globalThis, 'container');
  });

  it('partage l’instance du conteneur, donc le budget de la session', async () => {
    const get = jest.fn(() => RUNTIME);
    installContainer({ has: (name) => name === 'runtime', get });
    expect(await getRuntime()).toBe(RUNTIME);
    expect(await getRuntime()).toBe(RUNTIME);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('crée une instance locale quand le conteneur est inutilisable', async () => {
    const fail = (): never => {
      throw new Error('conteneur incomplet');
    };
    installContainer({ has: fail, get: fail });
    const { finOps } = await getRuntime();
    expect(finOps.calculateLambda()).toBe(0);
  });

  it('la cascade dépense sur ce budget et s’arrête quand il est dépassé', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const recordUsage = jest.fn<FinOps['recordUsage']>().mockReturnValue({ budgetSafe: false });
    const runtime = { finOps: { calculateLambda: () => 0.5, recordUsage } };
    installContainer({ has: () => true, get: () => runtime });
    const { providerRouter } = await import('../../../providers/index.js');
    const cascade = providerRouter as unknown as CascadeInternals;
    const chat = jest.fn<Chat>().mockResolvedValue({
      content: 'ok',
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    });
    const call = cascade._invokeAdapter({
      messages: [{ role: 'user', content: 'test' }],
      options: { max_tokens: 1000 },
      family: 'groq',
      adapter: { chat },
      model: 'modele',
      keyIndex: 1,
      quotaManager: null,
    });
    await expect(call).rejects.toThrow('BUDGET_EXCEEDED');
    expect(recordUsage).toHaveBeenCalledWith('modele', 3, 2);
    expect(chat.mock.calls[0]?.[1].max_tokens).toBe(500);
  });
});
