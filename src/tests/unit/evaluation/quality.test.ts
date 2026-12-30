import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AdapterChatResult, ToolCall } from '../../../providers/types.js';
import { judgeResponse } from '../../../services/evaluation/armor/qualityVerdict.js';
import { SensitiveVault } from '../../../services/evaluation/armor/SensitiveVault.js';
import type { AuditedCall } from '../../../services/evaluation/audit/buildCallRecord.js';
import {
  EvaluationInterceptor,
  type RoutedResponse,
} from '../../../services/evaluation/EvaluationInterceptor.js';

const SECRET = `sk-${'a1B2c3D4'.repeat(5)}`;
const TOKEN = '[[HM_EMAIL_3f9a2c81d0b4]]';
const USER = { role: 'user', content: 'Bonjour' };
const TOOLS = [{ function: { name: 'lire' } }];

const call = (name: string, args: string): ToolCall => ({
  id: 'appel-1',
  type: 'function',
  function: { name, arguments: args },
});
const calling = (name: string, args = '{}'): AdapterChatResult => ({
  content: null,
  toolCalls: [call(name, args)],
});
const PAST_CALL = { role: 'assistant', content: null, tool_calls: [call('chercher', '{}')] };
const TOOL_RESULT = { role: 'tool', tool_call_id: 'appel-1', content: 'envoyé' };

const judge = (response: AdapterChatResult, messages: unknown[] = [USER]) =>
  judgeResponse(response, { messages, tools: TOOLS, allowlist: [] });

describe('judgeResponse', () => {
  it.each<[string, AdapterChatResult, string[]]>([
    ['un texte', { content: 'Bonjour' }, []],
    ['un appel correct', calling('lire', '{"a":1}'), []],
    ['un appel sans argument', calling('lire', ''), []],
    ['une réponse vide', { content: '  \n' }, ['empty_response']],
    ['une réflexion sans réponse', { content: null, thought: 'hum' }, ['empty_response']],
    ['un JSON interrompu', calling('lire', '{"a":"deb'), ['invalid_tool_json']],
    ['des arguments qui ne sont pas un objet', calling('lire', '[1]'), ['invalid_tool_json']],
    ['un outil inventé', calling('inventer'), ['unknown_tool']],
    ['un secret écrit en clair', { content: `clé : ${SECRET}` }, ['secret_leak']],
  ])('%s', (_case, response, expected) => {
    expect(judge(response)).toEqual(expected);
  });

  it.each(['length', 'max_tokens', 'MAX_TOKENS', 'max_output_tokens'])(
    'reconnaît la troncature annoncée par « %s »',
    (finishReason) => {
      expect(judge({ content: 'début', finishReason })).toEqual(['truncated']);
    },
  );

  it('laisse passer ce que la boucle de l’agent sait corriger', () => {
    expect(judge(calling('lire', '```json\n{"a":1,}\n```'))).toEqual([]);
  });

  it('accepte un outil déjà appelé, même s’il n’est plus proposé', () => {
    expect(judge(calling('chercher'), [USER, PAST_CALL, TOOL_RESULT])).toEqual([]);
  });

  it('accepte le silence après un outil : l’action était la réponse', () => {
    expect(judge({ content: '' }, [USER, PAST_CALL, TOOL_RESULT])).toEqual([]);
  });

  it('signale un jeton abîmé, dans le texte comme dans un appel', () => {
    const judgeTokens = (response: AdapterChatResult) =>
      judgeResponse(response, {
        messages: [USER],
        tools: TOOLS,
        allowlist: [],
        issuedTokens: new Set([TOKEN]),
      });
    expect(judgeTokens({ content: `à ${TOKEN}` })).toEqual([]);
    expect(judgeTokens({ content: `à ${TOKEN.slice(1)}` })).toEqual(['unresolved_placeholder']);
    const args = JSON.stringify({ to: TOKEN.replace('b4', '') });
    expect(judgeTokens(calling('lire', args))).toEqual(['unresolved_placeholder']);
  });

  it('respecte les valeurs à ne jamais masquer', () => {
    const response = { content: SECRET };
    expect(judgeResponse(response, { messages: [USER], allowlist: [SECRET] })).toEqual([]);
  });
});

describe('verdict dans l’audit', () => {
  const recorded: AuditedCall[] = [];
  const route = jest.fn<(messages: unknown[]) => Promise<RoutedResponse>>();
  let mode: 'observe' | 'enforce';
  let logError: jest.SpiedFunction<typeof console.error>;
  const interceptor = new EvaluationInterceptor({
    settings: () => ({ mode, allowlist: [] }),
    assertAllowed: () => Promise.resolve(),
    record: (entry) => recorded.push(entry),
    openVault: () =>
      Promise.resolve({ vault: new SensitiveVault(), keep: () => Promise.resolve() }),
  });
  const run = (content: string) => interceptor.run([{ role: 'user', content }], {}, route);

  beforeEach(() => {
    recorded.length = 0;
    mode = 'observe';
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('réunit les défauts des réponses écartées et ceux de la réponse servie, sans doublon', async () => {
    route.mockResolvedValue({
      content: '',
      finishReason: 'length',
      rejectedFor: ['unknown_tool', 'empty_response'],
    });
    await run('Bonjour');
    expect(recorded).toMatchObject([
      { status: 'success', qualityIssues: ['unknown_tool', 'empty_response', 'truncated'] },
    ]);
  });

  it('en `enforce`, reconnaît les jetons envoyés et signale les autres', async () => {
    mode = 'enforce';
    route.mockResolvedValueOnce({ content: 'Écrit à [[HM_EMAIL_1]]' });
    route.mockResolvedValueOnce({ content: 'Écrit à [[HM_EMAIL_2]]' });
    await run('Écris à awa.diop@example.com');
    await run('Écris à awa.diop@example.com');
    expect(recorded.map(({ qualityIssues }) => qualityIssues)).toEqual([
      [],
      ['unresolved_placeholder'],
    ]);
  });

  it('sert quand même une réponse que le contrôle ne sait pas lire', async () => {
    const answer = { content: 'ok', toolCalls: [{}], rejectedFor: ['empty_response'] };
    route.mockResolvedValue(answer as unknown as RoutedResponse);
    expect(await run('Bonjour')).toBe(answer);
    expect(recorded[0]?.qualityIssues).toEqual(['empty_response']);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('Réponse non contrôlée'));
  });
});
