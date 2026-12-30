import { extractErrorMessage } from '../../utils/errorMessages.js';
import { conversationVaults } from './armor/ConversationVaults.js';
import { mayReceiveSecrets, toolsReceivingSecrets } from './armor/secretTools.js';
import type { SensitiveVault } from './armor/SensitiveVault.js';
import { startEgressAudit } from './auditEgress.js';
import { MaskingFailedError } from './EvaluationInterceptor.js';
import { evaluationSettings } from './evaluationSettings.js';
import { agentBlockGate } from './governance/AgentBlockGate.js';
import { LIVE_SENSITIVE_DATA_RULES } from './sensitiveDataRules.js';

type ToolArguments = Record<string, unknown>;
type ToolResult = Record<string, unknown>;

/** Le texte échangé pendant une session ; l'audio n'y figure pas, il n'est pas masquable. */
export interface LiveSession {
  readonly systemPrompt?: string;
  readonly executeTool: (name: string, args: ToolArguments) => Promise<ToolResult>;
}

interface LiveAnswer {
  readonly transcribedText: string | null;
}

const UNMASKABLE_RESULT: ToolResult = {
  error: 'MASKING_FAILED',
  message: 'The tool ran, but its result could not be masked and is withheld. Do not run it again.',
};

/**
 * Entoure une session Gemini Live, qui ne passe pas par `chat()` : suspension, masquage du prompt
 * et des résultats d'outils, réinsertion dans les arguments, puis une ligne d'audit sans contenu.
 * La voix de l'utilisateur part telle quelle, dans tous les modes.
 */
export async function guardLiveSession<R extends LiveAnswer>(
  model: string,
  original: LiveSession,
  open: (session: LiveSession) => Promise<R>,
): Promise<R> {
  const settings = evaluationSettings();
  if (settings.mode === 'off') {
    await agentBlockGate.assertCurrentAgentAllowed();
    return open(original);
  }

  const record = startEgressAudit({ kind: 'speech', family: 'gemini', model });
  try {
    await agentBlockGate.assertCurrentAgentAllowed();
  } catch (error: unknown) {
    record({ status: 'blocked' });
    throw error;
  }

  const isEnforced = settings.mode === 'enforce';
  const systemPrompt = original.systemPrompt ?? '';
  const { vault, keep, recall } = await conversationVaults.open([systemPrompt], settings);
  const secretTools = toolsReceivingSecrets(settings.secret_tools);
  const qualityIssues = new Set<string>();
  const reportUnmaskable = (error: unknown): void => {
    qualityIssues.add('masking_failed');
    console.error(`[Model Armor] Masquage impossible : ${extractErrorMessage(error)}`);
  };
  const audit = (status: 'success' | 'failure'): void =>
    record({ status, redactions: vault.counts(), qualityIssues: [...qualityIssues] });

  const maskPrompt = async (): Promise<string> => {
    try {
      const masked = vault.scrub(systemPrompt);
      if (!isEnforced) return systemPrompt;
      await keep();
      return `${LIVE_SENSITIVE_DATA_RULES}\n${masked}`;
    } catch (error: unknown) {
      reportUnmaskable(error);
      if (isEnforced) throw new MaskingFailedError(error);
      return systemPrompt;
    }
  };
  const executeTool: LiveSession['executeTool'] = async (name, args) => {
    let result: ToolResult;
    try {
      const realArguments = isEnforced ? restoreArguments(name, args, vault, secretTools) : args;
      result = await original.executeTool(name, realArguments);
    } catch (error: unknown) {
      // Gemini reçoit ce message, qui cite souvent les arguments.
      result = { error: extractErrorMessage(error) };
    }
    try {
      if (isEnforced) await recall(result);
      const masked = maskResult(result, vault);
      if (!isEnforced) return result;
      await keep();
      return masked;
    } catch (error: unknown) {
      reportUnmaskable(error);
      return isEnforced ? UNMASKABLE_RESULT : result;
    }
  };

  try {
    const answer = await open({ systemPrompt: await maskPrompt(), executeTool });
    audit('success');
    const { transcribedText } = answer;
    if (!isEnforced || !transcribedText) return answer;
    return { ...answer, transcribedText: vault.restoreText(transcribedText) };
  } catch (error: unknown) {
    audit('failure');
    throw error;
  }
}

function restoreArguments(
  name: string,
  args: ToolArguments,
  vault: SensitiveVault,
  secretTools: readonly string[],
): ToolArguments {
  const serialized = JSON.stringify(args);
  const withSecrets = mayReceiveSecrets(name, serialized, secretTools);
  return JSON.parse(vault.restoreToolArguments(serialized, { withSecrets })) as ToolArguments;
}

/**
 * Masqué sous sa forme sérialisée, celle qui part : le nom d'un champ y révèle un secret sans
 * forme reconnaissable. Le tableau garde un JSON lisible quand l'outil renvoie un simple texte.
 */
function maskResult(result: ToolResult, vault: SensitiveVault): ToolResult {
  const [masked] = JSON.parse(vault.scrub(JSON.stringify([result]))) as [ToolResult];
  return masked;
}
