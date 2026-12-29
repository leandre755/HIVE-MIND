import { eventBus } from '../../core/events.js';
import { db } from '../supabase.js';
import { hashChatId } from './agentContext.js';
import { SensitiveVault } from './armor/SensitiveVault.js';
import { auditTrail } from './audit/AuditTrail.js';
import { EvaluationRepository } from './audit/EvaluationRepository.js';
import { evaluationSettings } from './evaluationSettings.js';
import { EventRegistry } from './registry/EventRegistry.js';

/** Ouvre l'audit. Un échec est journalisé sans empêcher le bot de démarrer. */
export async function startEvaluation(): Promise<void> {
  const { mode, allowlist } = evaluationSettings();
  if (mode === 'off') return;
  if (!db.client) {
    console.error('[Audit] Désactivé : Supabase non configuré.');
    return;
  }
  if (!(await auditTrail.start(new EvaluationRepository(db.client)))) return;

  if (hashChatId('') === null) {
    console.warn(
      '[Audit] EVALUATION_HASH_KEY absente : conversation non citée, jetons oubliés après chaque appel.',
    );
  }
  const kept = new Set(allowlist);
  new EventRegistry({
    bus: eventBus,
    record: (event) => auditTrail.recordEvent(event),
    mask: (text) => new SensitiveVault(kept).scrub(text),
  }).start();
  console.log(`[Audit] Actif en mode ${mode}.`);
}
