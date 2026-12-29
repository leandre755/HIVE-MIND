import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import { z } from 'zod';
import { HuggingFaceAdapter } from '../../../providers/adapters/huggingface.js';
import type { AdapterChatOptions, ChatMessage } from '../../../providers/types.js';
import { defineZodTool } from '../../../utils/toolExecution.js';

const TOOL = {
  type: 'function',
  function: {
    name: 'get_time',
    description: 'Heure actuelle dans une ville',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};
const CALL = {
  id: 'call_1',
  type: 'function',
  function: { name: 'get_time', arguments: '{"city":"Paris"}' },
};
const OTHER_CALL = {
  id: 'call_2',
  type: 'function',
  function: { name: 'get_time', arguments: '{"city":"Lomé"}' },
};
const QUESTION = { role: 'user', content: 'Quelle heure est-il à Paris ?' };
const USAGE = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };
const TEXT_ANSWER = {
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: USAGE,
};
const TOOL_ANSWER = {
  choices: [
    {
      message: {
        content: null,
        reasoning_content: 'Deux villes.',
        tool_calls: [CALL, OTHER_CALL],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: USAGE,
};

/** Serveur réel : on lit le corps HTTP tel qu'il part vers le routeur. */
describe('HuggingFaceAdapter : appels d’outils', () => {
  let answer: unknown = TEXT_ANSWER;
  let sent: Record<string, unknown> = {};
  let authorization: string | undefined;
  const adapter = new HuggingFaceAdapter();

  const server = createServer((request, response) => {
    let raw = '';
    authorization = request.headers.authorization;
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      raw += chunk;
    });
    request.on('end', () => {
      sent = JSON.parse(raw) as Record<string, unknown>;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(answer));
    });
  });

  const chat = (options: AdapterChatOptions = {}, messages: ChatMessage[] = [QUESTION]) =>
    adapter.chat(messages, { model: 'modele', ...options });

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    adapter.client = new OpenAI({
      baseURL: `http://127.0.0.1:${port}/v1`,
      apiKey: 'cle',
      maxRetries: 0,
    });
  });

  beforeEach(() => {
    answer = TEXT_ANSWER;
    sent = {};
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('transmet les définitions d’outils dans la requête HTTP', async () => {
    await chat({ tools: [TOOL] });
    expect(sent['tools']).toEqual([TOOL]);
    expect(sent['tool_choice']).toBe('auto');
  });

  it('n’envoie pas les champs internes d’un outil du dépôt', async () => {
    const bashTool = defineZodTool({
      name: 'execute_bash_command',
      description: 'Exécute une commande',
      schema: z.object({ command: z.string() }),
      execute: async () => 'ok',
    });
    await chat({ tools: [bashTool] });
    expect(sent['tools']).toStrictEqual([{ type: 'function', function: bashTool.function }]);
  });

  it('s’authentifie avec la clé choisie par le routeur', async () => {
    await chat({ apiKey: 'cle-2' });
    expect(authorization).toBe('Bearer cle-2');
    await chat();
    expect(authorization).toBe('Bearer cle');
  });

  it('renvoie les appels natifs au format lu par le cœur', async () => {
    answer = TOOL_ANSWER;
    const result = await chat({ tools: [TOOL] });
    expect(result.toolCalls).toEqual([CALL, OTHER_CALL]);
    expect(result.reasoningContent).toBe('Deux villes.');
    expect(result.content).toBeNull();
    expect(result.finishReason).toBe('tool_calls');
  });

  it('rend la consommation là où le routeur la compte', async () => {
    const result = await chat();
    expect(result.content).toBe('ok');
    expect(result.toolCalls).toBeNull();
    expect(result.usage).toEqual(USAGE);
  });

  it('renvoie l’appel et son résultat au tour suivant, sans champ interne', async () => {
    const call = { role: 'assistant', content: null, tool_calls: [CALL] };
    const toolResult = { role: 'tool', tool_call_id: 'call_1', name: 'get_time', content: '14:05' };
    await chat({ tools: [TOOL] }, [
      QUESTION,
      {
        ...call,
        tool_calls: [{ ...CALL, thought_signature: 'sig-gemini' }],
        reasoning_content: 'Il faut lire l’heure.',
        thought: 'interne',
      },
      toolResult,
    ]);
    expect(sent['messages']).toStrictEqual([
      QUESTION,
      { ...call, reasoning_content: 'Il faut lire l’heure.' },
      toolResult,
    ]);
  });

  it.each([undefined, []])('n’envoie ni tools ni tool_choice sans outil (%p)', async (tools) => {
    await chat({ tools });
    expect(sent).not.toHaveProperty('tools');
    expect(sent).not.toHaveProperty('tool_choice');
  });

  it.each([
    [0, 0],
    [undefined, 0.7],
  ])('envoie la température %p comme %p', async (temperature, expected) => {
    await chat({ temperature });
    expect(sent['temperature']).toBe(expected);
  });

  it.each([[[]], [[{ finish_reason: 'error' }]]])(
    'échoue au lieu de rendre une réponse vide (%j)',
    async (choices) => {
      answer = { choices };
      await expect(chat()).rejects.toThrow('sans réponse');
    },
  );
});
