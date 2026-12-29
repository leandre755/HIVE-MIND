import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';
process.env.NODE_ENV = 'test';

const { botCore } = await import('../../../core/index.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { InvalidCallCounter } = await import('../../../core/toolCalls.js');
const { safeReadFileSync } = await import('../../../utils/safeFs.js');

type Message = Record<string, unknown>;
type Bot = Record<string, (...args: unknown[]) => Promise<unknown>>;
const bot = botCore as unknown as Bot;

const TOOL = {
  function: {
    name: 'fetch_page',
    parameters: { type: 'object', properties: { page: { type: 'integer' } }, required: ['page'] },
  },
};
const call = (id: string, args = '{"page":1}', name = 'fetch_page') => ({
  id,
  function: { name, arguments: args },
});
const savedPath = (text: unknown): string => /Full text in <([^>]+)>/.exec(String(text))?.[1] ?? '';

function mockExecution(result: unknown) {
  const logAction = jest.fn(async () => null);
  const prototype = Object.getPrototypeOf(botCore) as Record<string, unknown>;
  const services = {
    db: { logAction },
    actionMemory: { pulseAction: async () => {} },
    agentMemory: { logAction, hasRecentFailure: async () => ({ hasFailure: false }) },
  };
  for (const [name, service] of Object.entries(services)) {
    jest.spyOn(prototype, name, 'get').mockReturnValue(service);
  }
  jest.spyOn(bot, '_evaluateSentinelRules').mockResolvedValue(null);
  const execute = jest.spyOn(pluginLoader, 'execute').mockResolvedValue(result as never);
  return { execute, logAction };
}

const dispatch = (calls: unknown[], history: Message[]) =>
  bot._dispatchToolCallsBatch(
    calls,
    undefined,
    history,
    [TOOL],
    new InvalidCallCounter(),
    2,
    'chat',
    { chatId: 'chat', sourceChannel: 'test' },
    {},
    'main',
    [],
    1,
  );

describe('tool results in the reasoning loop', () => {
  beforeEach(() => {
    for (const method of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shortens each result, keeps its full text and logs the short one', async () => {
    const text = 'données '.repeat(20_000);
    const { logAction } = mockExecution({ success: true, llmOutput: text });
    const history: Message[] = [];
    await dispatch([call('a')], history);
    const { content } = history[1];
    expect(String(content).length).toBeLessThan(30_000);
    expect(safeReadFileSync(savedPath(content))).toBe(text);
    expect(JSON.stringify(logAction.mock.calls).length).toBeLessThan(2 * 31_000);
  });

  it('writes the full text where the real tools can read it', async () => {
    const { default: bash } = await import('../../../plugins/base/dev_tools/BashTool.js');
    const { default: search } = await import('../../../plugins/base/dev_tools/SearchTools.js');
    const { persistentShell } = await import('../../../plugins/base/dev_tools/PersistentShell.js');
    mockExecution(null).execute.mockImplementation((async (name: string, args: never) =>
      name === 'execute_bash_command'
        ? bash.execute(args, { chatId: 'chat', sourceChannel: 'test' }, name)
        : search.execute(args, { chatId: 'chat', sourceChannel: 'test' }, name)) as never);
    const history: Message[] = [];
    const run = async (name: string, args: object) => {
      await dispatch([call('a', JSON.stringify(args), name)], history);
      return String(history.at(-1)?.content);
    };

    const shown = await run('execute_bash_command', { command: 'seq 1 20000' });
    const path = savedPath(shown);
    expect(shown).not.toContain('\\n10000\\n');
    expect(
      await run('read_file', { file_path: path, start_line: 10_000, end_line: 10_001 }),
    ).toMatch(/10000.*10001/);
    expect(
      await run('execute_bash_command', { command: `head -n 10000 "${path}" | tail -n 1` }),
    ).toBe('{"stdout":"10000","exitCode":0}');
    expect(await run('grep_search', { query: '12345', search_path: path })).toContain('12345');

    const root = path.slice(0, path.indexOf('/hive_tool_results'));
    expect(await run('grep_search', { query: '12345', search_path: root })).toContain('No results');
    expect(await run('list_directory', { dir_path: root })).not.toContain('hive_tool_results');
    for (const [name, key] of [
      ['grep_search', 'search_path'],
      ['list_directory', 'dir_path'],
    ]) {
      const args = { query: '12345', [key]: `${root}/hive_tool_results` };
      expect(await run(name, args)).toContain('one by one');
    }
    persistentShell.shutdown();
  }, 60_000);

  it.each([
    [10, 100_000],
    [100, 64_000],
  ])('keeps %d results read together within the limit', async (count, limit) => {
    mockExecution({ success: true, llmOutput: 'x'.repeat(50_000) });
    jest.spyOn(bot, '_historyCharLimit').mockReturnValue(limit as never);
    const history: Message[] = [];
    const calls = Array.from({ length: count }, (_, index) => call(`c${index}`));
    await dispatch(calls, history);
    expect(history).toHaveLength(count + 1);
    const results = history.slice(1).map(({ content }) => String(content).length);
    expect(results.reduce((total, length) => total + length)).toBeLessThanOrEqual(limit);
  });

  it('runs repaired arguments and shows them in the history', async () => {
    const { execute } = mockExecution({ success: true });
    const history: Message[] = [];
    await dispatch([call('a', '{"page":"5",}')], history);
    expect(execute.mock.calls[0].slice(0, 2)).toEqual(['fetch_page', { page: 5 }]);
    expect(history[0].tool_calls).toEqual([call('a', '{"page":5}')]);
  });

  it('keeps the history readable for providers after unreadable arguments', async () => {
    const { execute } = mockExecution({ success: true });
    const history: Message[] = [];
    await dispatch([call('a', '{"page": 5')], history);
    expect(execute).not.toHaveBeenCalled();
    expect(history[0].tool_calls).toEqual([call('a', '{}')]);
    expect(history[1].content).toContain('cut off');
  });

  it('gives a plan the whole result, and logs the short one', async () => {
    const text = 'données '.repeat(20_000);
    const { execute, logAction } = mockExecution({ success: true, llmOutput: text });
    const run = () => bot._safeExecuteTool(call('a'), { chatId: 'chat', resultLimit: Infinity });
    expect(await run()).toEqual({ success: true, llmOutput: text });
    expect(JSON.stringify(logAction.mock.calls).length).toBeLessThan(2 * 31_000);
    execute.mockResolvedValue({ success: false, message: text } as never);
    expect(JSON.stringify(await run()).length).toBeLessThan(31_000);
  });

  it('gives each plan step the whole result and the summary a short one', async () => {
    const text = 'données '.repeat(20_000);
    mockExecution({ success: true, message: text });
    const { planner } = await import('../../../services/agentic/Planner.js');
    const plan = {
      goal: 'But',
      steps: [
        { id: 1, action: 'Lire' },
        { id: 2, action: 'Écrire' },
      ],
    };
    jest.spyOn(planner, 'needsPlanning').mockResolvedValue(true);
    jest.spyOn(planner, 'plan').mockResolvedValue(plan as never);
    jest.spyOn(planner, 'review').mockResolvedValue({ success: true } as never);
    jest.spyOn(bot, '_generatePlannerApologyOrSummary').mockResolvedValue('Bilan');
    let first: unknown;
    jest.spyOn(planner, 'execute').mockImplementation((async (
      _plan: unknown,
      { executeToolFn }: { executeToolFn: (...args: unknown[]) => Promise<unknown> },
    ) => {
      first = await executeToolFn(call('a'), { chatId: 'chat' });
      const failure = { error: true, message: 'E42' };
      return { completed: [1], failed: [2], results: { 1: first, 2: failure } };
    }) as never);
    const actionMemory = { pulseAction: async () => {}, completeAction: async () => {} };
    jest
      .spyOn(Object.getPrototypeOf(botCore) as Record<string, unknown>, 'actionMemory', 'get')
      .mockReturnValue(actionMemory);

    const history: Message[] = [];
    await bot._runPlannerSubflow('But', 'But', 'chat', {}, [TOOL], {}, 'main', history);
    expect(first).toEqual({ success: true, message: text });
    const statuses = String(jest.mocked(bot._generatePlannerApologyOrSummary).mock.calls[0][5]);
    expect(statuses).toContain('Step 2 (Écrire): ❌ — ❌ E42');
    expect(statuses.length).toBeLessThan(3_000);
  });

  it('refuses a call written as text whose arguments were cut off', async () => {
    const extract = bot._extractTextToolCalls.bind(botCore) as unknown as (text: string) => {
      function: { arguments: string };
    }[];
    const read = (text: string) => extract(text)[0].function.arguments;
    expect(read('<tool_call>fetch_page({"page": )</tool_call>')).toBe('{"page":');
    expect(read('<tool_call>fetch_page({"page": 5})</tool_call>')).toBe('{"page":5}');
  });

  it('shortens the result of a program too', async () => {
    mockExecution(null);
    const ptcResult = { result: 'y'.repeat(50_000), metadata: { toolCallCount: 3 } };
    jest.spyOn(bot, '_executePtcCode').mockResolvedValue(ptcResult);
    const { result, metadata } = (await bot._safeExecuteTool(
      call('a', '{"code":"x"}', 'code_execution'),
      { chatId: 'chat', resultLimit: 5_000 },
    )) as typeof ptcResult;
    expect(result.length).toBeLessThan(5_500);
    expect(metadata).toEqual({ toolCallCount: 3 });
  });

  it('shortens the result of a program run during a voice call', async () => {
    const { ptcExecutor } = await import('../../../services/ptc/index.js');
    jest
      .spyOn(ptcExecutor, 'execute')
      .mockResolvedValue({ result: 'y'.repeat(50_000), metadata: {} } as never);
    const { result } = (await bot._executeLiveTool(
      'code_execution',
      { code: 'x' },
      { chatId: 'chat' },
      [],
      {},
    )) as { result: string };
    expect(result.length).toBeLessThan(31_000);
  });

  describe('when the history is too long', () => {
    const optimize = botCore._optimizeHistory.bind(botCore);
    const result = (id: string, name = 'fetch_page') => ({
      role: 'tool',
      tool_call_id: id,
      name,
      content: id.repeat(10_000),
    });

    it('never cuts results the model has not read yet', () => {
      const unread = ['c', 'd', 'e', 'f', 'g', 'h'].map((id) => result(id));
      const history = [
        { role: 'system', content: 's' },
        { role: 'user', content: 'u' },
        { role: 'assistant', content: null, tool_calls: [call('a'), call('b')] },
        result('a'),
        result('b', 'read_file'),
        { role: 'assistant', content: null, tool_calls: unread.map((m) => call(m.tool_call_id)) },
        ...unread,
      ];
      const optimized = optimize(history) as { content: string }[];
      expect(optimized.slice(6).map(({ content }) => content.length)).toEqual(
        Array.from({ length: 6 }, () => 10_000),
      );
      expect(safeReadFileSync(savedPath(optimized[3].content))).toBe('a'.repeat(10_000));
      expect(optimized[4].content).toContain('Use read_file again');

      const before = optimized[3].content;
      expect((optimize(optimized as never) as typeof optimized)[3].content).toBe(before);
    });
  });
});

describe('at the step limit', () => {
  const run = (history: Message[] = []) =>
    bot._runReActLoop('But', 'But', 'chat', { chatId: 'chat' }, history, [TOOL], {}, 'main');

  function useModel(finalAnswer: () => Promise<unknown>) {
    jest.spyOn(bot, '_runPlannerSubflow').mockResolvedValue({ planned: false });
    jest.spyOn(bot, '_optimizeReActHistory').mockResolvedValue(undefined);
    jest.spyOn(bot, '_updateContextWindowStats').mockReturnValue(undefined as never);
    const execute = jest.spyOn(bot, '_validateAndExecuteSingleTool').mockImplementation(((
      { id }: { id: string },
      ...rest: unknown[]
    ) => {
      (rest[8] as unknown[]).push({ name: 'fetch_page', args_summary: '', result_summary: '' });
      return Promise.resolve({ role: 'tool', tool_call_id: id, name: 'fetch_page', content: 'ok' });
    }) as never);
    const setPresence = jest.fn(async () => {});
    const transport = jest.replaceProperty(botCore, 'transport', { setPresence } as never);
    const chat = jest.spyOn(bot, '_chatWithProviderRouter');
    chat.mockImplementation(async (...args: unknown[]) => {
      const last = (args[0] as Message[]).at(-1);
      if (String(last?.content).startsWith('[SYSTEM] The maximum')) return finalAnswer();
      return { response: { toolCalls: [call('x')] }, newFamily: 'f', budgetExhausted: false };
    });
    return { chat, execute, transport };
  }

  beforeEach(() => {
    for (const method of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('asks the model for a summary after the last results', async () => {
    const content = '<think>hm</think>Fait : A. Reste : B, avec <title>x</title>.';
    const { chat, execute, transport } = useModel(async () => ({ response: { content } }));
    const history: Message[] = [];
    const { finalResponse } = (await run(history)) as { finalResponse: string };
    expect(finalResponse).toBe('Fait : A. Reste : B, avec <title>x</title>.');
    expect(chat).toHaveBeenCalledTimes(11);
    expect(execute).toHaveBeenCalledTimes(10);
    expect(history.at(-1)?.role).toBe('tool');
    transport.restore();
  });

  it.each([
    [
      'calls a tool again',
      async () => ({ response: { content: 'Je vérifie.', toolCalls: [call('y')] } }),
    ],
    ['writes a tool call', async () => ({ response: { content: '<fetch_page>1</fetch_page>' } })],
    ['has no budget left', async () => ({ response: null, budgetExhausted: true })],
    ['is unavailable', () => Promise.reject(new Error('503'))],
  ])('says honestly that it stopped when the model %s', async (_case, answer) => {
    const { execute, transport } = useModel(answer);
    const { finalResponse } = (await run()) as { finalResponse: string };
    expect(finalResponse).toContain('après 10 étapes, sans avoir terminé');
    expect(finalResponse).toContain('fetch_page (10)');
    expect(execute).toHaveBeenCalledTimes(10);
    transport.restore();
  });
});
