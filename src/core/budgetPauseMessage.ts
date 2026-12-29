import type { BudgetPeriod } from '../services/runtime/SpendingBudget.js';

export function budgetPauseMessage(period: BudgetPeriod | null): string {
  return period === 'month'
    ? '⚠️ **Budget du mois épuisé.** Je me mets en pause et je reprends le 1er du mois prochain.'
    : '⚠️ **Budget du jour épuisé.** Je me mets en pause et je reprends demain.';
}
