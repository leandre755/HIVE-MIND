import type { AdapterChatResult } from '../../providers/types.js';
import { extractErrorMessage } from '../../utils/errorMessages.js';
import { currentAgentContext } from './agentContext.js';
import { conversationVaults, type OpenVault } from './armor/ConversationVaults.js';
import { judgeResponse, type JudgedCall } from './armor/qualityVerdict.js';
import { scrubMessages } from './armor/scrubMessages.js';
import { mayReceiveSecrets, toolsReceivingSecrets } from './armor/secretTools.js';
import { SensitiveVault } from './armor/SensitiveVault.js';
import { auditTrail } from './audit/AuditTrail.js';
import type { AuditedCall } from './audit/buildCallRecord.js';
import { evaluationSettings, type EvaluationSettings } from './evaluationSettings.js';
import { agentBlockGate } from './governance/AgentBlockGate.js';

export interface RoutedResponse extends AdapterChatResult {
  usedFamily?: string;
  usedModel?: string;
  costUsd?: number;
  /** Défauts des réponses écartées avant celle-ci. */
  rejectedFor?: readonly string[];
}

interface RequestedCall {
  readonly family?: string;
  readonly model?: string;
  readonly tools?: readonly unknown[];
}

export interface InterceptorDependencies {
  readonly settings: () => EvaluationSettings;
  /** Lève une erreur si l'agent courant est suspendu. */
  readonly assertAllowed: () => Promise<void>;
  /** N'attend pas l'écriture et ne lève jamais. */
  readonly record: (call: AuditedCall) => void;
  readonly openVault: (messages: unknown[], settings: EvaluationSettings) => Promise<OpenVault>;
}

type CallOutcome = Omit<AuditedCall, 'context' | 'startedAt' | 'durationMs'>;

/** Le code en tête de message survit aux couches qui ne transmettent que le texte. */
export class MaskingFailedError extends Error {
  constructor(cause: unknown) {
    super('MASKING_FAILED: données sensibles non masquables, appel refusé.', { cause });
    this.name = 'MaskingFailedError';
  }
}

/** Entoure un appel au modèle : suspension, masquage, réinsertion, puis une seule ligne d'audit. */
export class EvaluationInterceptor {
  constructor(private readonly dependencies: InterceptorDependencies) {}

  async run<R extends RoutedResponse>(
    messages: unknown[],
    requested: RequestedCall,
    route: (messages: unknown[]) => Promise<R>,
  ): Promise<R> {
    const settings = this.dependencies.settings();
    const { mode, allowlist } = settings;
    if (mode === 'off') {
      await this.dependencies.assertAllowed();
      return route(messages);
    }

    const audit = this.startAudit(requested);
    await this.refuseSuspendedAgent(audit);

    const isEnforced = mode === 'enforce';
    const { vault, keep } = isEnforced
      ? await this.dependencies.openVault(messages, settings)
      : { vault: new SensitiveVault(new Set(allowlist)), keep: undefined };
    const masking = maskMessages(messages, vault);
    if ('error' in masking) {
      console.error(`[Model Armor] Masquage impossible : ${extractErrorMessage(masking.error)}`);
      if (isEnforced) {
        audit({ status: 'failure', qualityIssues: ['masking_failed'] });
        throw new MaskingFailedError(masking.error);
      }
      return routeWithoutContent(messages, route, audit);
    }

    const { maskedMessages } = masking;
    await keep?.();
    let response: R;
    try {
      response = await route(isEnforced ? maskedMessages : messages);
    } catch (error: unknown) {
      const maskedResponse = { error: vault.scrub(extractErrorMessage(error)) };
      audit({ status: 'failure', maskedMessages, maskedResponse, redactions: vault.counts() });
      throw error;
    }

    const { tools } = requested;
    const issuedTokens = isEnforced ? new Set(vault.entries().map(([token]) => token)) : undefined;
    const qualityIssues = issuesOf(response, { messages, tools, allowlist, issuedTokens });
    const served = isEnforced
      ? restoreResponse(response, vault, toolsReceivingSecrets(settings.secret_tools))
      : response;
    const maskedResponse = maskResponse(served, vault);
    const redactions = vault.counts();
    audit({ ...successOf(served), qualityIssues, maskedMessages, maskedResponse, redactions });
    return served;
  }

  /** Le contexte est lu une seule fois : hors d'un tour, chaque lecture ouvre une autre trace. */
  private startAudit(requested: RequestedCall): (outcome: CallOutcome) => void {
    const context = currentAgentContext();
    const startedAt = new Date();
    const start = performance.now();
    const { family, model } = requested;
    return (outcome) => {
      const durationMs = performance.now() - start;
      this.dependencies.record({ context, startedAt, durationMs, family, model, ...outcome });
    };
  }

  private async refuseSuspendedAgent(audit: (outcome: CallOutcome) => void): Promise<void> {
    try {
      await this.dependencies.assertAllowed();
    } catch (error: unknown) {
      audit({ status: 'blocked' });
      throw error;
    }
  }
}

/** En `observe`, un masquage impossible n'empêche pas l'appel : seul son contenu manque à l'audit. */
async function routeWithoutContent<R extends RoutedResponse>(
  messages: unknown[],
  route: (messages: unknown[]) => Promise<R>,
  audit: (outcome: CallOutcome) => void,
): Promise<R> {
  const qualityIssues = ['masking_failed'];
  try {
    const response = await route(messages);
    audit({ ...successOf(response), qualityIssues });
    return response;
  } catch (error: unknown) {
    audit({ status: 'failure', qualityIssues });
    throw error;
  }
}

function successOf({ usedFamily, usedModel, usage, costUsd }: RoutedResponse): CallOutcome {
  return { status: 'success', family: usedFamily, model: usedModel, usage, costUsd };
}

/** Un contrôle impossible ne fait pas perdre une réponse déjà payée. */
function issuesOf(response: RoutedResponse, call: JudgedCall): string[] {
  const rejectedFor = response.rejectedFor ?? [];
  try {
    return [...new Set([...rejectedFor, ...judgeResponse(response, call)])];
  } catch (error: unknown) {
    console.error(`[Évaluation] Réponse non contrôlée : ${extractErrorMessage(error)}`);
    return [...rejectedFor];
  }
}

function isMessage(message: unknown): message is object {
  return typeof message === 'object' && message !== null && !Array.isArray(message);
}

function maskMessages(
  messages: unknown[],
  vault: SensitiveVault,
): { maskedMessages: object[] } | { error: unknown } {
  try {
    if (!messages.every(isMessage)) throw new TypeError('Message qui n’est pas un objet.');
    return { maskedMessages: scrubMessages(messages, vault) };
  } catch (error: unknown) {
    return { error };
  }
}

/** Le raisonnement du modèle garde ses jetons : il n'est ni affiché ni exécuté. */
function restoreResponse<R extends RoutedResponse>(
  response: R,
  vault: SensitiveVault,
  secretTools: readonly string[],
): R {
  return {
    ...response,
    content: response.content && vault.restoreText(response.content),
    toolCalls:
      response.toolCalls &&
      response.toolCalls.map((call) => ({
        ...call,
        function: {
          ...call.function,
          // Un modèle peut omettre les arguments d'un outil qui n'en a pas.
          arguments:
            call.function.arguments &&
            vault.restoreToolArguments(call.function.arguments, {
              withSecrets: mayReceiveSecrets(
                call.function.name,
                call.function.arguments,
                secretTools,
              ),
            }),
        },
      })),
  };
}

/** Masque aussi ce que le modèle a écrit de lui-même. Une forme inattendue n'est pas conservée. */
function maskResponse(response: RoutedResponse, vault: SensitiveVault): object | undefined {
  const { content, thought, toolCalls, finishReason } = response;
  try {
    const [masked] = scrubMessages([{ content, thought, toolCalls, finishReason }], vault);
    return masked;
  } catch (error: unknown) {
    console.error(`[Model Armor] Réponse non auditée : ${extractErrorMessage(error)}`);
    return undefined;
  }
}

export const evaluationInterceptor = new EvaluationInterceptor({
  settings: evaluationSettings,
  assertAllowed: () => agentBlockGate.assertCurrentAgentAllowed(),
  record: (call) => auditTrail.record(call),
  openVault: (messages, settings) => conversationVaults.open(messages, settings),
});
