import { randomUUID } from 'node:crypto';
import { extractErrorMessage } from '../../../utils/errorMessages.js';
import type { EvaluationRepository } from '../audit/EvaluationRepository.js';
import { UNBLOCKABLE_AGENT, type AgentBlockGate } from './AgentBlockGate.js';
import type { AgentAssessment } from './assessAgent.js';

const DAY_MS = 86_400_000;
const BLOCK_DURATION_MS = DAY_MS;

export interface BlockRequestOptions {
  readonly store: Pick<EvaluationRepository, 'insertBlock'>;
  readonly gate: Pick<AgentBlockGate, 'isBlocked' | 'refresh'>;
  /** Un silence vaut refus. */
  readonly ask: (question: string) => Promise<{ readonly granted: boolean }>;
}

/** Demande à un humain de suspendre un agent. Sans accord explicite, rien n'est bloqué. */
export class BlockRequests {
  private readonly pendingAgents = new Set<string>();
  /** Anomalies déjà tranchées : elles restent 24 h dans la fenêtre de notation. */
  private readonly decidedAt = new Map<string, number>();

  /** Ne lève jamais : la réponse peut arriver bien après la fin de la tâche. */
  async propose(assessment: AgentAssessment, options: BlockRequestOptions): Promise<void> {
    const { agent_id } = assessment;
    const codes = this.undecidedCodes(assessment);
    const isExcluded = agent_id === UNBLOCKABLE_AGENT || options.gate.isBlocked(agent_id);
    if (isExcluded || codes.length === 0 || this.pendingAgents.has(agent_id)) return;

    this.pendingAgents.add(agent_id);
    try {
      const { granted } = await options.ask(
        `Suspendre l'agent ${agent_id} pendant 24 h. Anomalies critiques : ${codes.join(', ')}.`,
      );
      for (const code of codes) this.decidedAt.set(`${agent_id}:${code}`, Date.now());
      if (granted) await this.block(agent_id, codes, options);
    } catch (error: unknown) {
      console.error(`[Gouvernance] ${agent_id} non suspendu : ${extractErrorMessage(error)}`);
    } finally {
      this.pendingAgents.delete(agent_id);
    }
  }

  private undecidedCodes({ agent_id, anomalies }: AgentAssessment): string[] {
    return anomalies
      .filter(({ severity }) => severity === 'critical')
      .map(({ code }) => code)
      .filter((code) => {
        const decidedAt = this.decidedAt.get(`${agent_id}:${code}`);
        return decidedAt === undefined || Date.now() - decidedAt >= DAY_MS;
      });
  }

  private async block(
    agentId: string,
    codes: readonly string[],
    { store, gate }: BlockRequestOptions,
  ): Promise<void> {
    await store.insertBlock({
      id: randomUUID(),
      agent_id: agentId,
      reason: codes.join(', '),
      // Le numéro de la personne est une donnée privée : il reste hors de la base.
      approved_by: 'administrator',
      expires_at: new Date(Date.now() + BLOCK_DURATION_MS).toISOString(),
    });
    await gate.refresh();
    console.warn(`[Gouvernance] ${agentId} suspendu pour 24 h.`);
  }
}

export const blockRequests = new BlockRequests();
