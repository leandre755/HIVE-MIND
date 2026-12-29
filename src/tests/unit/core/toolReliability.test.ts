import { afterEach, describe, expect, it, jest } from '@jest/globals';

process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';
process.env.NODE_ENV = 'test';

const { botCore } = await import('../../../core/index.js');
const { container } = await import('../../../core/ServiceContainer.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { providerRouter } = await import('../../../providers/index.js');
const { ContextWindowService } = await import('../../../services/runtime/ContextWindowService.js');
const { InvalidCallCounter } = await import('../../../core/toolCalls.js');
const { historyCharLimit } = await import('../../../core/context/historyWindow.js');

type Message = Record<string, unknown>;
type Call = { id: string; function: { name: string; arguments: string } };
type Bot = Record<string, (...args: unknown[]) => Promise<unknown>>;
const bot = botCore as unknown as Bot;

const call = (id: string, name: string, args = '{}'): Call => ({
  id,
  function: { name, arguments: args },
});

function useContextWindow(usage?: { percentage: number }) {
  const contextWindow = new ContextWindowService();
  if (usage) {
    jest
      .spyOn(contextWindow, 'getUsage')
      .mockReturnValue({ limit: 131072, consumed: 120000, model: 'test', ...usage });
  }
  jest.spyOn(container, 'has').mockReturnValue(true);
  jest.spyOn(container, 'get').mockReturnValue(contextWindow as never);
  return contextWindow;
}

describe('tool reliability', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('history compaction', () => {
    const request = 'Corrige le bug du login';
    const history = (): Message[] => [
      { role: 'system', content: 'Prompt' },
      { role: 'user', content: 'Ancien message' },
      { role: 'user', content: request },
      { role: 'assistant', content: null, tool_calls: [call('old', 'read_file')] },
      { role: 'tool', tool_call_id: 'old', content: 'ancien' },
      { role: 'assistant', content: null, tool_calls: [call('a', 'x'), call('b', 'y')] },
      { role: 'tool', tool_call_id: 'a', content: '1' },
      { role: 'tool', tool_call_id: 'b', content: '2' },
    ];

    it('keeps the request and every tool result with its call', async () => {
      useContextWindow({ percentage: 0.9 });
      const chat = jest
        .spyOn(providerRouter, 'chat')
        .mockResolvedValue({ content: 'RÉSUMÉ' } as never);
      const messages = history();
      const original = history();
      await bot._optimizeReActHistory(messages, 'chat', request);

      expect(messages[0].content).toContain('RÉSUMÉ');
      expect(messages.slice(1)).toEqual([original[2], ...original.slice(5)]);
      const prompt = JSON.stringify(chat.mock.calls[0]);
      expect(prompt).toContain('Ancien message');
      expect(prompt).not.toContain(request);
    });

    it('cuts old results instead when the summary fails', async () => {
      useContextWindow({ percentage: 0.9 });
      jest.spyOn(providerRouter, 'chat').mockRejectedValue(new Error('indisponible'));
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const messages = history();
      messages[4].content = 'x'.repeat(300_000);
      await bot._optimizeReActHistory(messages, 'chat', request);
      expect(messages).toHaveLength(8);
      expect(messages[4].content).toContain('[TRONQUÉ:');
    });

    it('leaves results whole while the model window has room', async () => {
      useContextWindow({ percentage: 0.1 });
      const messages = history();
      messages[4].content = 'x'.repeat(60_000);
      await bot._optimizeReActHistory(messages, 'chat', request);
      expect(messages[4].content).toHaveLength(60_000);
    });

    it('protects the request through the whole reasoning loop', async () => {
      jest.spyOn(bot, '_runPlannerSubflow').mockResolvedValue({ planned: false });
      const optimize = jest.spyOn(bot, '_optimizeReActHistory').mockResolvedValue(undefined);
      jest.spyOn(bot, '_chatWithProviderRouter').mockResolvedValue({ budgetExhausted: true });
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const messages = history();
      await bot._runReActLoop(request, request, 'chat', {}, messages, [], {}, 'main');
      expect(optimize.mock.calls[0]).toContain(request);
    });

    it('keeps the smallest limit for a model whose window is unknown', async () => {
      const contextWindow = useContextWindow({ percentage: 0.1 });
      contextWindow.setActiveModel('moonshot-v1-8k');
      const messages = history();
      messages[4].content = 'x'.repeat(30_000);
      await bot._optimizeReActHistory(messages, 'chat', request);
      expect(messages[4].content).toContain('[TRONQUÉ:');
    });

    it.each([
      [undefined, 25_000],
      [32_768, 65_536],
      [1_048_576, 100_000],
    ])('for a window of %s tokens, cuts above %i characters', (tokens, limit) => {
      expect(historyCharLimit(tokens)).toBe(limit);
    });
  });

  it('runs calls in the requested order and groups neighbouring reads only', async () => {
    const events: string[] = [];
    jest.spyOn(bot, '_validateAndExecuteSingleTool').mockImplementation(async (value) => {
      const { id, function: fn } = value as Call;
      events.push(`start ${id}`);
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      events.push(`end ${id}`);
      return { role: 'tool', tool_call_id: id, name: fn.name };
    });
    const setPresence = jest.fn(async () => {});
    const transport = jest.replaceProperty(botCore, 'transport', { setPresence } as never);
    const history: Message[] = [];
    const calls = [
      call('edit', 'edit_file'),
      call('read1', 'read_file'),
      call('read2', 'grep_search'),
      call('bash', 'execute_bash_command'),
    ];
    const context = [
      undefined,
      history,
      [],
      new InvalidCallCounter(),
      2,
      'chat',
      { sourceChannel: 'cli' },
      {},
    ];
    await bot._dispatchToolCallsBatch(calls, ...context, 'main', [], 2);
    transport.restore();

    expect(events).toEqual([
      'start edit',
      'end edit',
      'start read1',
      'start read2',
      'end read1',
      'end read2',
      'start bash',
      'end bash',
    ]);
    expect(history.slice(1).map((message) => message.tool_call_id)).toEqual([
      'edit',
      'read1',
      'read2',
      'bash',
    ]);
    expect(setPresence).toHaveBeenCalledTimes(3);
  });

  describe('action log', () => {
    it.each([
      [{ success: true, message: 'ok' }, 'success', null],
      ['texte', 'success', null],
      [undefined, 'success', null],
      [{ success: false, error: 'disque plein', message: 'autre' }, 'error', 'disque plein'],
      [{ success: false, error: true, message: 'refusé' }, 'error', 'refusé'],
      [{ success: false, llmOutput: 'code 1' }, 'error', 'code 1'],
      [{ success: false }, 'error', "L'outil a signalé un échec."],
    ])('records %j as %s', async (result, status, reason) => {
      const logged = jest.fn(async (..._args: unknown[]) => undefined);
      jest.spyOn(pluginLoader, 'execute').mockResolvedValue(result as never);
      jest.spyOn(bot, '_evaluateSentinelRules').mockResolvedValue(null);
      const logAction = jest.fn(async (..._args: unknown[]) => undefined);
      const getters = Object.getPrototypeOf(botCore) as typeof botCore;
      jest.spyOn(getters, 'agentMemory', 'get').mockReturnValue({
        logAction: logged,
        hasRecentFailure: async () => ({ hasFailure: false }),
      } as never);
      jest.spyOn(getters, 'db', 'get').mockReturnValue({ logAction } as never);
      jest
        .spyOn(getters, 'actionMemory', 'get')
        .mockReturnValue({ pulseAction: async () => {} } as never);
      await bot._safeExecuteTool(call('1', 'outil'), {
        chatId: 'chat',
        message: { chatId: 'chat' },
      });

      expect(logged.mock.calls[0].slice(4)).toEqual([status, reason]);
      expect(logAction).toHaveBeenCalledWith(
        'chat',
        'outil',
        {},
        result,
        status === 'success',
        reason,
      );
    });
  });

  it('counts invalid calls by tool, never runs them, and starts over after a valid one', async () => {
    const execute = jest.spyOn(bot, '_safeExecuteTool').mockResolvedValue({ success: true });
    const parameters = {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    };
    const tools = [{ function: { name: 'outil', parameters } }];
    const failures = new InvalidCallCounter();
    const run = async (id: string, args: string, sameResponse = false) => {
      if (!sameResponse) failures.startResponse();
      const context = [tools, failures, 2, 'chat', {}, {}, 'main', [], []];
      return (await bot._validateAndExecuteSingleTool(call(id, 'outil', args), ...context)) as {
        content: string;
      };
    };

    const answers = [
      await run('1', '{}'),
      await run('1b', '{}', true),
      await run('1c', '{}', true),
      await run('2', '{}'),
      await run('3', '{}'),
    ];
    expect(answers.map(({ content }) => content.includes('Do not call it'))).toEqual([
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(execute).not.toHaveBeenCalled();

    await run('4', '{"path":""}');
    expect(execute).toHaveBeenCalledTimes(1);
    expect((await run('5', '{}')).content).not.toContain('Do not call it');
  });
});
