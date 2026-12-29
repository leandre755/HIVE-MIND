import { randomUUID } from 'node:crypto';
import { BotEvents } from '../../../core/events.js';
import { toolOutcome } from '../../../core/toolCalls.js';
import { extractErrorMessage } from '../../../utils/errorMessages.js';
import { currentAgentContext, type AgentContext } from '../agentContext.js';
import type { EvaluationEventRecord } from '../audit/EvaluationRepository.js';
import { withoutUnstorableCharacters } from '../audit/storableContent.js';

/** Donne accès à tous les outils : l'agent qui le possède n'a pas de liste fermée. */
const UNIVERSAL_TOOL = 'use_tool';
const MAX_DETAIL_LENGTH = 500;

type Handler = (...args: unknown[]) => void;

interface ToolEventBus {
  subscribe(event: string, handler: Handler): void;
  unsubscribe(event: string, handler: Handler): void;
}

export interface EventRegistryOptions {
  readonly bus: ToolEventBus;
  readonly record: (event: EvaluationEventRecord) => void;
  /** Retire les données sensibles d'un message d'erreur, qui cite souvent les arguments. */
  readonly mask: (text: string) => string;
}

/** Enregistre le résultat de chaque outil : son nom et son erreur, jamais ses arguments. */
export class EventRegistry {
  private isListening = false;

  constructor(private readonly options: EventRegistryOptions) {}

  start(): void {
    if (this.isListening) return;
    this.isListening = true;
    this.options.bus.subscribe(BotEvents.PLUGIN_EXECUTED, this.onExecuted);
    this.options.bus.subscribe(BotEvents.PLUGIN_ERROR, this.onError);
  }

  stop(): void {
    this.isListening = false;
    this.options.bus.unsubscribe(BotEvents.PLUGIN_EXECUTED, this.onExecuted);
    this.options.bus.unsubscribe(BotEvents.PLUGIN_ERROR, this.onError);
  }

  private readonly onExecuted: Handler = (event) => {
    this.recordSafely(event, ({ result }) => toolOutcome(result).reason);
  };

  private readonly onError: Handler = (event) => {
    this.recordSafely(event, ({ error }) => extractErrorMessage(error));
  };

  /**
   * Ne lève jamais : l'événement est publié depuis le bloc `try` de l'outil, une erreur ici
   * ferait passer un outil réussi pour un échec.
   */
  private recordSafely(
    event: unknown,
    failureOf: (event: Record<string, unknown>) => string | null,
  ): void {
    try {
      const fields = event as Record<string, unknown>;
      const name = String(fields.name);
      const failure = failureOf(fields);
      const context = currentAgentContext();
      this.record(context, failure === null ? 'tool_success' : 'tool_failure', name, failure);
      if (isOutOfTopology(name, context)) this.record(context, 'out_of_topology_tool', name, null);
    } catch (error: unknown) {
      console.error(`[Audit] Événement d'outil perdu : ${extractErrorMessage(error)}`);
    }
  }

  private record(
    { agent_id, trace_id }: AgentContext,
    kind: EvaluationEventRecord['kind'],
    name: string,
    failure: string | null,
  ): void {
    this.options.record({
      id: randomUUID(),
      created_at: new Date().toISOString(),
      agent_id,
      trace_id,
      kind,
      name,
      // Masquer avant de couper : une donnée coupée en deux n'est plus reconnue.
      detail:
        failure === null
          ? null
          : withoutUnstorableCharacters(this.options.mask(failure).slice(0, MAX_DETAIL_LENGTH)),
    });
  }
}

/** Sans liste connue (service interne, commande tapée), rien n'est reproché. */
function isOutOfTopology(name: string, { allowed_tools }: AgentContext): boolean {
  if (allowed_tools === undefined || allowed_tools.includes(UNIVERSAL_TOOL)) return false;
  return !allowed_tools.includes(name);
}
