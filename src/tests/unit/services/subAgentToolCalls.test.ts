import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';

const { SubAgentEngine } = await import('../../../services/agentic/SubAgentEngine.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { providerRouter } = await import('../../../providers/index.js');
const { safeReadFileSync } = await import('../../../utils/safeFs.js');

type Message = Record<string, unknown>;

const TOOL = {
  function: {
    name: 'fetch_page',
    parameters: { type: 'object', properties: { page: { type: 'integer' } }, required: ['page'] },
  },
};
const call = (id: string, args: string) => ({
  id,
  type: 'function',
  function: { name: 'fetch_page', arguments: args },
});

/** Lance un sous-agent face à un modèle qui donne ces réponses, et renvoie ce qu'il a reçu. */
async function runWith(answers: object[], maxIterations = 5) {
  const requests: Message[][] = [];
  jest.spyOn(providerRouter, 'chat').mockImplementation((async (history: Message[]) => {
    requests.push(structuredClone(history));
    return answers[requests.length - 1];
  }) as never);
  const engine = new SubAgentEngine({
    name: 'Test',
    systemPrompt: 'Prompt',
    allowedTools: ['fetch_page'],
    maxIterations,
  } as never);
  const result = await engine.run('Mission', {} as never);
  return { requests, result };
}

describe('SubAgentEngine', () => {
  beforeEach(() => {
    for (const method of ['log', 'warn', 'error'] as const) {
      jest.spyOn(console, method).mockImplementation(() => {});
    }
    jest.spyOn(pluginLoader, 'getToolDefinitions').mockReturnValue([TOOL] as never);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('repairs arguments, shortens results and keeps their full text', async () => {
    const text = 'z'.repeat(80_000);
    const execute = jest
      .spyOn(pluginLoader, 'execute')
      .mockResolvedValue({ success: true, message: text } as never);
    const { requests, result } = await runWith([
      { toolCalls: [call('a', '{"page":"5"}'), call('b', '{"page":')] },
      { content: 'Rapport' },
    ]);

    expect(result.message).toContain('Rapport');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0].slice(0, 2)).toEqual(['fetch_page', { page: 5 }]);
    const [assistant, shortened, refused] = requests[1].slice(-3);
    expect(assistant.tool_calls).toEqual([call('a', '{"page":5}'), call('b', '{}')]);
    const { message } = JSON.parse(String(shortened.content)) as { message: string };
    expect(message.length).toBeLessThan(31_000);
    expect(safeReadFileSync(/Full text in <([^>]+)>/.exec(message)![1])).toBe(text);
    expect(refused.content).toContain('cut off');
  });

  it('answers every pending call before asking for the final report', async () => {
    const execute = jest.spyOn(pluginLoader, 'execute');
    const { requests } = await runWith(
      [{ toolCalls: [call('a', '{}'), call('b', '{"page":')] }, { content: 'Fin' }],
      1,
    );
    expect(execute).not.toHaveBeenCalled();
    const answered = requests[1].filter(({ role }) => role === 'tool');
    expect(answered.map((message) => message.tool_call_id)).toEqual(['a', 'b']);
    expect(requests[1].at(-1)?.role).toBe('user');
    expect(JSON.stringify(requests[1])).toContain(JSON.stringify(call('b', '{}')));
  });
});
