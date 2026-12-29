import { config } from '../../config/index.js';

/**
 * `observe` : l'original part au fournisseur, seule une copie masquée est auditée.
 * `enforce` : le fournisseur ne reçoit que la copie masquée.
 */
export interface EvaluationSettings {
  readonly mode: 'off' | 'observe' | 'enforce';
  /** Valeurs à ne jamais masquer, comme une adresse de support publique. */
  readonly allowlist: readonly string[];
  /** Outils qui reçoivent la vraie valeur d'un secret. Aucun par défaut. */
  readonly secret_tools?: readonly string[];
  /** Durée de conservation d'une donnée après sa dernière utilisation. */
  readonly placeholder_ttl_days?: number;
}

const DISABLED: EvaluationSettings = { mode: 'off', allowlist: [] };

export function evaluationSettings(): EvaluationSettings {
  return config.app.evaluation ?? DISABLED;
}
