import { currentAgentContext } from './agentContext.js';
import { SensitiveVault } from './armor/SensitiveVault.js';
import { auditTrail } from './audit/AuditTrail.js';
import type { EvaluationCallRecord } from './audit/EvaluationRepository.js';
import { evaluationSettings } from './evaluationSettings.js';

export interface EgressTarget {
  readonly kind: Exclude<EvaluationCallRecord['kind'], 'chat'>;
  readonly family: string;
  readonly model?: string;
}

/**
 * Entoure un envoi à un fournisseur qui ne passe pas par `chat()`. Seules les métadonnées sont
 * enregistrées. `send` reçoit la fonction de masquage du mode en vigueur et l'applique au texte
 * à vectoriser ; un texte à lire à voix haute n'est pas masqué, le jeton serait prononcé.
 * Une exception ou un résultat absent comptent comme un échec.
 */
export async function auditEgress<T>(
  target: EgressTarget,
  send: (mask: (text: string) => string) => Promise<T>,
): Promise<T> {
  const { mode, allowlist } = evaluationSettings();
  if (mode === 'off') return send((text) => text);

  const vault = new SensitiveVault(new Set(allowlist));
  const mask = (text: string): string => {
    const masked = vault.scrubByKind(text);
    return mode === 'enforce' ? masked : text;
  };
  const context = currentAgentContext();
  const startedAt = new Date();
  const start = performance.now();
  const record = (status: 'success' | 'failure'): void => {
    const durationMs = performance.now() - start;
    const redactions = vault.counts();
    auditTrail.record({ ...target, context, startedAt, durationMs, status, redactions });
  };

  try {
    const result = await send(mask);
    record(result === null || result === undefined ? 'failure' : 'success');
    return result;
  } catch (error: unknown) {
    record('failure');
    throw error;
  }
}
