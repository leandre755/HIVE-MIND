import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { AgentContext } from '../../../services/evaluation/agentContext.js';

process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';
process.env.REDIS_URL = 'redis://localhost:6379';

const { botCore } = await import('../../../core/index.js');
const { tieredContextLoader } = await import('../../../core/context/TieredContextLoader.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { currentAgentContext } = await import('../../../services/evaluation/agentContext.js');

type AsyncStep = (...args: unknown[]) => Promise<unknown>;
type TurnSteps = Record<
  | '_handleMessage'
  | '_checkAutonomousEventTriggers'
  | '_handleTextCommandOrInterception'
  | '_shouldProcessMessage'
  | '_recordUserMessageAndPresence'
  | '_prepareUserContentAndContext'
  | '_runReActLoop'
  | '_naturalDelay'
  | '_handleVoiceResponseOrFallback'
  | '_sendFinalResponseAndRecord',
  AsyncStep
>;

const steps = botCore as unknown as TurnSteps;

function recordTurn(blueprint: unknown): Map<string, AgentContext> {
  const seen = new Map<string, AgentContext>();
  const record =
    (step: string, result: unknown): AsyncStep =>
    async () => {
      seen.set(step, currentAgentContext());
      return result;
    };
  jest.spyOn(botCore, 'workingMemory', 'get').mockReturnValue({} as typeof botCore.workingMemory);
  jest.spyOn(botCore, 'runtime', 'get').mockReturnValue({} as typeof botCore.runtime);
  jest.spyOn(steps, '_checkAutonomousEventTriggers').mockResolvedValue(undefined);
  jest.spyOn(steps, '_handleTextCommandOrInterception').mockResolvedValue(false);
  jest.spyOn(steps, '_shouldProcessMessage').mockResolvedValue({ process: true });
  jest.spyOn(steps, '_recordUserMessageAndPresence').mockResolvedValue(undefined);
  jest.spyOn(steps, '_prepareUserContentAndContext').mockImplementation(record('prepare', 'salut'));
  jest.spyOn(steps, '_naturalDelay').mockResolvedValue(undefined);
  jest.spyOn(steps, '_handleVoiceResponseOrFallback').mockResolvedValue(false);
  jest
    .spyOn(steps, '_runReActLoop')
    .mockImplementation(
      record('loop', { finalResponse: 'Bonjour', iterations: 1, toolsUsedThisTurn: [] }),
    );
  jest.spyOn(steps, '_sendFinalResponseAndRecord').mockImplementation(record('send', undefined));
  jest.spyOn(tieredContextLoader, 'load').mockResolvedValue({
    blueprint,
    systemPrompt: '',
    history: [],
  } as unknown as Awaited<ReturnType<typeof tieredContextLoader.load>>);
  jest.spyOn(pluginLoader, 'getRelevantTools').mockResolvedValue([]);
  jest.spyOn(pluginLoader, 'findTextHandler').mockReturnValue(null);
  return seen;
}

const MESSAGE = {
  data: { chatId: 'chat', sender: 'user', senderName: 'U', text: 'salut', isGroup: false },
};

describe('Identité de l’agent pendant un tour', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("attribue la boucle et l'envoi à l'agent du blueprint chargé, sur une seule trace", async () => {
    const allowed_tools = ['send_message'];
    const seen = recordTurn({ metadata: { id: 'group_agent' }, action_space: { allowed_tools } });
    await steps._handleMessage(MESSAGE);

    const prepare = seen.get('prepare');
    expect(prepare?.agent_id).toBe(botCore.currentBlueprint.metadata.id);
    const groupContext = { ...prepare, agent_id: 'group_agent', allowed_tools };
    expect(seen.get('loop')).toEqual(groupContext);
    expect(seen.get('send')).toEqual(groupContext);
    expect(currentAgentContext().agent_id).toBe('system');
  });

  it("garde l'agent courant quand le contexte ne fournit pas de blueprint", async () => {
    const seen = recordTurn(undefined);
    await steps._handleMessage(MESSAGE);
    expect(seen.get('loop')?.agent_id).toBe(botCore.currentBlueprint.metadata.id);
  });

  it('ouvre une trace par message', async () => {
    const first = recordTurn(undefined);
    await steps._handleMessage(MESSAGE);
    const second = recordTurn(undefined);
    await steps._handleMessage(MESSAGE);
    expect(first.get('loop')?.trace_id).toBeDefined();
    expect(second.get('loop')?.trace_id).not.toBe(first.get('loop')?.trace_id);
  });

  it("n'envoie rien quand la réponse est vide", async () => {
    const seen = recordTurn(undefined);
    jest
      .spyOn(steps, '_runReActLoop')
      .mockResolvedValue({ finalResponse: '  ', iterations: 1, toolsUsedThisTurn: [] });
    await steps._handleMessage(MESSAGE);
    expect(seen.has('prepare')).toBe(true);
    expect(seen.has('send')).toBe(false);
  });

  it.each([
    ["AGENT_BLOCKED: l'agent hive_main est suspendu", 'suspendu par l’administrateur'],
    ['BUDGET_EXCEEDED: dépassé', 'Budget de session épuisé'],
    ['autre panne', 'j’ai bugué'],
  ])('explique à l’utilisateur un tour arrêté par « %s »', async (failure, expected) => {
    recordTurn(undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    jest.spyOn(botCore.transport, 'setPresence').mockResolvedValue(undefined);
    const send = jest
      .spyOn(botCore.transport, 'sendUniversalResponse')
      .mockResolvedValue(undefined);
    jest.spyOn(steps, '_runReActLoop').mockRejectedValue(new Error(failure));
    await steps._handleMessage(MESSAGE);
    const { markdown } = (send.mock.calls[0]?.[1] ?? {}) as { markdown: string };
    expect(markdown.replaceAll("'", '’')).toContain(expected);
  });

  it("n'envoie pas de texte après une réponse vocale", async () => {
    const seen = recordTurn(undefined);
    jest.spyOn(steps, '_handleVoiceResponseOrFallback').mockResolvedValue(true);
    await steps._handleMessage(MESSAGE);
    expect(seen.has('loop')).toBe(true);
    expect(seen.has('send')).toBe(false);
  });
});
