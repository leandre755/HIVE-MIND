import { config } from '../../config/index.js';

/**
 * `observe` : l'original part au fournisseur, seule une copie masquée est auditée.
 * `enforce` : le fournisseur ne reçoit que la copie masquée.
 */
export interface EvaluationSettings {
  readonly mode: 'off' | 'observe' | 'enforce';
  /** Valeurs à ne jamais masquer, comme une adresse de support publique. */
  readonly allowlist: readonly string[];
}

const DISABLED: EvaluationSettings = { mode: 'off', allowlist: [] };

export function evaluationSettings(): EvaluationSettings {
  return config.app.evaluation ?? DISABLED;
}
