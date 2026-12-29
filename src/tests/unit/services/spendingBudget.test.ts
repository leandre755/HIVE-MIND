import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { budgetPauseMessage } from '../../../core/budgetPauseMessage.js';
import { AppConfigSchema } from '../../../config/config.schema.js';
import { redis, switchToMock } from '../../../services/redisClient.js';
import { redisSpendingStore } from '../../../services/runtime/redisSpendingStore.js';
import { SpendingBudget, type SpendingStore } from '../../../services/runtime/SpendingBudget.js';
import { safeReadFileSync } from '../../../utils/safeFs.js';

const LIMITS = { daily_usd: 2, monthly_usd: 5 };
const flush = async (): Promise<void> => {
  await jest.advanceTimersByTimeAsync(0);
};
const goTo = (instant: string): void => {
  jest.setSystemTime(new Date(instant));
};

class MemoryStore implements SpendingStore {
  public readonly totals = new Map<string, number>();
  public isDown = false;

  public async add(key: string, amount: number): Promise<number> {
    if (this.isDown) throw new Error('hors ligne');
    const total = (this.totals.get(key) ?? 0) + amount;
    this.totals.set(key, total);
    return total;
  }
}

let warn: jest.SpiedFunction<typeof console.warn>;

beforeEach(() => {
  jest.useFakeTimers();
  goTo('2026-12-29T12:00:00Z');
  warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('périodes', () => {
  it('remet le jour à zéro à minuit, heure locale, et garde le mois', () => {
    const budget = new SpendingBudget(LIMITS, 'Europe/Paris');
    budget.add(2);
    expect(budget.exhaustedPeriod()).toBe('day');

    goTo('2026-12-29T22:59:59Z');
    expect(budget.spentUsd()).toEqual({ day: 2, month: 2 });
    goTo('2026-12-29T23:00:00Z');
    expect(budget.spentUsd()).toEqual({ day: 0, month: 2 });
    expect(budget.exhaustedPeriod()).toBeNull();
  });

  it('bloque sur le mois même un jour neuf, puis repart le 1er', () => {
    const budget = new SpendingBudget(LIMITS, 'Europe/Paris');
    budget.add(5);
    goTo('2026-12-31T12:00:00Z');
    expect(budget.spentUsd()).toEqual({ day: 0, month: 5 });
    expect(budget.usageRatio()).toBe(1);
    expect(budget.exhaustedPeriod()).toBe('month');

    goTo('2026-12-31T23:00:00Z');
    expect(budget.spentUsd()).toEqual({ day: 0, month: 0 });
    expect(budget.exhaustedPeriod()).toBeNull();
  });

  it('suit la période la plus entamée et additionne sans erreur d’arrondi', () => {
    const budget = new SpendingBudget({ daily_usd: 1, monthly_usd: 10 });
    for (let call = 0; call < 10; call++) budget.add(0.1);
    expect(budget.spentUsd().day).toBe(1);
    expect(budget.usageRatio()).toBe(1);
  });
});

describe('enregistrement', () => {
  it('retrouve les dépenses après un redémarrage', async () => {
    const store = new MemoryStore();
    const before = new SpendingBudget(LIMITS, 'Europe/Paris', store);
    before.add(1.5);
    await flush();

    const after = new SpendingBudget(LIMITS, 'Europe/Paris', store);
    await after.synchronize();
    expect(after.spentUsd()).toEqual({ day: 1.5, month: 1.5 });
  });

  it('ajoute au total enregistré une dépense faite avant sa lecture', async () => {
    const store = new MemoryStore();
    store.totals.set('budget:2026-12', 4_000_000_000);
    const budget = new SpendingBudget(LIMITS, 'Europe/Paris', store);
    budget.add(1);
    await flush();
    expect(budget.spentUsd()).toEqual({ day: 1, month: 5 });
    expect(budget.exhaustedPeriod()).toBe('month');
  });

  it('continue de compter pendant une panne, puis enregistre le retard', async () => {
    const store = new MemoryStore();
    const budget = new SpendingBudget(LIMITS, 'Europe/Paris', store);
    store.isDown = true;
    budget.add(0.5);
    await flush();
    expect(budget.spentUsd().day).toBe(0.5);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('non enregistrée'), 'hors ligne');

    store.isDown = false;
    budget.add(0.25);
    await flush();
    expect(store.totals.get('budget:2026-12-29')).toBe(750_000_000);
    expect(store.totals.get('budget:2026-12')).toBe(750_000_000);
  });

  it.each([true, false])(
    'ne reporte rien sur le jour suivant (enregistrement réussi : %s)',
    async (isSuccessful) => {
      let settle: () => void = () => undefined;
      const answer = new Promise<number>((resolve, reject) => {
        settle = () => (isSuccessful ? resolve(9_000_000_000) : reject(new Error('coupure')));
      });
      const add = jest.fn<SpendingStore['add']>().mockReturnValue(answer);
      const budget = new SpendingBudget(LIMITS, 'Europe/Paris', { add });
      const loading = budget.synchronize();
      goTo('2027-01-01T12:00:00Z');
      expect(budget.spentUsd()).toEqual({ day: 0, month: 0 });
      settle();
      await loading;
      expect(budget.spentUsd()).toEqual({ day: 0, month: 0 });
    },
  );

  it('garde les cumuls dans Redis au-delà de la fin de leur période', async () => {
    switchToMock(redis);
    const expire = jest.spyOn(redis, 'expire');
    const budget = new SpendingBudget(LIMITS, 'Europe/Paris', redisSpendingStore);
    budget.add(0.000_000_02);
    await flush();
    await expect(redis.get('budget:2026-12-29')).resolves.toBe('20');
    await expect(redis.get('budget:2026-12')).resolves.toBe('20');
    expect(expire).toHaveBeenCalledWith('budget:2026-12-29', 3 * 86_400);
    expect(expire).toHaveBeenCalledWith('budget:2026-12', 62 * 86_400);
  });
});

describe('réglages et message', () => {
  it.each(['src/config/config.json', 'src/config/defaults/config.json'])(
    '%s fixe les deux montants',
    (path) => {
      const settings = AppConfigSchema.parse(JSON.parse(safeReadFileSync(path, 'utf-8')));
      expect(settings.budget).toEqual({ daily_usd: 2, monthly_usd: 20 });
    },
  );

  it('dit quand le bot reprend', () => {
    expect(budgetPauseMessage('month')).toContain('1er du mois prochain');
    expect(budgetPauseMessage('day')).toContain('demain');
    expect(budgetPauseMessage(null)).toContain('demain');
  });
});
