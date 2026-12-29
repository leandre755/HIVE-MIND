import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { botCore } from '../../../core/index.js';
import { container, ServiceContainer } from '../../../core/ServiceContainer.js';
import { redis, switchToMock } from '../../../services/redisClient.js';
import { AIRuntimeInfrastructure } from '../../../services/runtime/RuntimeInfrastructure.js';
import { SpendingBudget } from '../../../services/runtime/SpendingBudget.js';

type AsyncStep = (...args: unknown[]) => Promise<unknown>;
const steps = botCore as unknown as Record<
  '_runPlannerSubflow' | '_optimizeReActHistory' | '_chatWithProviderRouter' | '_runReActLoop',
  AsyncStep
>;

/** Dépense déjà enregistrée ce mois-ci par une exécution précédente. */
const PAST_SPENDING = 5_000_000_000;

afterEach(() => {
  jest.restoreAllMocks();
});

describe('branchement dans le conteneur', () => {
  it('enregistre dans Redis la dépense de chaque appel, pour le jour et pour le mois', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    switchToMock(redis);
    const target = new ServiceContainer();
    await (
      target as unknown as { registerRuntimeServices(): Promise<void> }
    ).registerRuntimeServices();
    const { finOps } = target.get('runtime');
    await finOps.loadSpending();
    const { totalCost } = finOps.recordUsage('modele-de-test', 1_000_000, 0);
    // L'enregistrement part en arrière-plan : toutes ses étapes tiennent avant `setImmediate`.
    await new Promise((resolve) => setImmediate(resolve));

    const keys = await redis.keys('budget:*');
    expect(keys.map((key) => key.length).sort()).toEqual([14, 17]);
    for (const key of keys) {
      expect(Number(await redis.get(key))).toBe(Math.round(totalCost * 1_000_000_000));
    }
  });
});

describe('budget épuisé avant un redémarrage', () => {
  it('est relu au démarrage et met le bot en pause jusqu’au mois prochain', async () => {
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, level).mockImplementation(() => undefined);
    }
    const store = {
      add: async (key: string) => (/^budget:\d{4}-\d{2}$/.test(key) ? PAST_SPENDING : 0),
    };
    const budget = new SpendingBudget({ daily_usd: 2, monthly_usd: 5 }, 'Europe/Paris', store);
    const runtime = new AIRuntimeInfrastructure(budget);
    jest.spyOn(container, 'init').mockResolvedValue(undefined);
    container.register('workingMemory', { checkHealth: async () => ({ status: 'connected' }) });
    container.register('runtime', runtime);
    // Seule la reprise des dépenses est observée : la suite du démarrage n'a pas ses services.
    await botCore._initServices().catch(() => undefined);
    expect(runtime.finOps.calculateLambda()).toBe(1);

    jest.spyOn(steps, '_runPlannerSubflow').mockResolvedValue({ planned: false });
    jest.spyOn(steps, '_optimizeReActHistory').mockResolvedValue(undefined);
    jest
      .spyOn(steps, '_chatWithProviderRouter')
      .mockResolvedValue({ response: null, newFamily: null, budgetExhausted: true });
    const turn = await steps._runReActLoop('salut', 'salut', 'chat', {}, [], [], {}, 'hive_main');
    expect(turn).toMatchObject({
      finalResponse: expect.stringContaining('Budget du mois épuisé'),
      iterations: 1,
    });
  });
});
