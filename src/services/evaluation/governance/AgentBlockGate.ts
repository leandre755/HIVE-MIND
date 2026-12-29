import { extractErrorMessage } from '../../../utils/errorMessages.js';
import { currentAgentContext } from '../agentContext.js';
import type { ActiveBlock } from '../audit/EvaluationRepository.js';

const REFRESH_INTERVAL_MS = 30_000;
/** Services internes : les bloquer arrêterait les tâches du bot, sauvegardes comprises. */
export const UNBLOCKABLE_AGENT = 'system';

/** Le code en tête de message survit aux couches qui ne transmettent que le texte. */
export class AgentBlockedError extends Error {
  constructor(agentId: string, expiresAt: number) {
    const end = new Date(expiresAt).toISOString();
    super(`AGENT_BLOCKED: l'agent ${agentId} est suspendu jusqu'au ${end}.`);
    this.name = 'AgentBlockedError';
  }
}

/** Refuse les appels d'un agent suspendu par un humain. */
export class AgentBlockGate {
  private expirations: ReadonlyMap<string, number> = new Map();
  private lastRefreshAt = Number.NEGATIVE_INFINITY;
  private refreshing: Promise<void> | null = null;

  constructor(private readonly load: (now: Date) => Promise<readonly ActiveBlock[]>) {}

  /**
   * Seul le premier appel attend la base ; les suivants utilisent l'état connu pendant qu'il est
   * relu. Une base injoignable garde cet état : une panne ne doit pas couper tous les agents.
   */
  async assertCurrentAgentAllowed(now = Date.now()): Promise<void> {
    const { agent_id } = currentAgentContext();
    if (agent_id === UNBLOCKABLE_AGENT) return;
    const isFirstRead = !Number.isFinite(this.lastRefreshAt);
    if (now - this.lastRefreshAt >= REFRESH_INTERVAL_MS) {
      const refresh = this.refresh(now);
      if (isFirstRead) await refresh;
    }
    const expiresAt = this.expirationOf(agent_id, now);
    if (expiresAt !== null) throw new AgentBlockedError(agent_id, expiresAt);
  }

  isBlocked(agentId: string, now = Date.now()): boolean {
    return this.expirationOf(agentId, now) !== null;
  }

  /** Ne lève jamais. Les appels simultanés partagent la même lecture. */
  refresh(now = Date.now()): Promise<void> {
    this.refreshing ??= this.read(now).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async read(now: number): Promise<void> {
    try {
      const blocks = await this.load(new Date(now));
      const expirations = new Map<string, number>();
      for (const { agent_id, expires_at } of blocks) {
        const latest = Math.max(expirations.get(agent_id) ?? 0, Date.parse(expires_at));
        expirations.set(agent_id, latest);
      }
      this.expirations = expirations;
    } catch (error: unknown) {
      console.error(`[Gouvernance] Blocages non relus : ${extractErrorMessage(error)}`);
    }
    this.lastRefreshAt = now;
  }

  private expirationOf(agentId: string, now: number): number | null {
    const expiresAt = this.expirations.get(agentId) ?? 0;
    return expiresAt > now ? expiresAt : null;
  }
}

/** Chargées à la demande : le routeur de modèles ne doit pas ouvrir la base à son import. */
async function loadActiveBlocks(now: Date): Promise<readonly ActiveBlock[]> {
  const [{ db }, { EvaluationRepository }] = await Promise.all([
    import('../../supabase.js'),
    import('../audit/EvaluationRepository.js'),
  ]);
  return db.client ? new EvaluationRepository(db.client).activeBlocks(now) : [];
}

export const agentBlockGate = new AgentBlockGate(loadActiveBlocks);
