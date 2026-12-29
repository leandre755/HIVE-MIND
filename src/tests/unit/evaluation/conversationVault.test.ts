import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ToolCall } from '../../../providers/types.js';
import { runInNewTrace } from '../../../services/evaluation/agentContext.js';
import {
  ConversationVaults,
  type VaultStore,
} from '../../../services/evaluation/armor/ConversationVaults.js';
import { redisVaultStore } from '../../../services/evaluation/armor/redisVaultStore.js';
import { ReleasedSecrets } from '../../../services/evaluation/armor/releasedSecrets.js';
import { SensitiveVault } from '../../../services/evaluation/armor/SensitiveVault.js';
import {
  mayReceiveSecrets,
  toolsReceivingSecrets,
} from '../../../services/evaluation/armor/secretTools.js';
import {
  EvaluationInterceptor,
  type RoutedResponse,
} from '../../../services/evaluation/EvaluationInterceptor.js';
import type { EvaluationSettings } from '../../../services/evaluation/evaluationSettings.js';
import { redis } from '../../../services/redisClient.js';

const EMAIL = 'awa.diop@example.com';
const LOGIN_CODE = 'Tr0ub4dor-et-cheval';
const DAY = 86_400;
const EMAIL_TOKEN = /\[\[HM_EMAIL_[0-9a-f]{12}\]\]/;
const SECRET_TOKEN = /\[\[HM_SECRET_[0-9a-f]{12}\]\]/;

const user = (content: string) => ({ role: 'user', content });
const toolCall = (name: string, args: string): ToolCall => ({
  id: 'appel-1',
  type: 'function',
  function: { name, arguments: args },
});

class MemoryStore implements VaultStore {
  readonly saved = new Map<string, string>();
  ttlSeconds = 0;

  load(keys: readonly string[]): Promise<(string | null)[]> {
    return Promise.resolve(keys.map((key) => this.saved.get(key) ?? null));
  }

  save(entries: ReadonlyMap<string, string>, ttlSeconds: number): Promise<void> {
    this.ttlSeconds = ttlSeconds;
    entries.forEach((value, key) => this.saved.set(key, value));
    return Promise.resolve();
  }
}

describe('coffre d’une conversation', () => {
  const initialKey = process.env.EVALUATION_HASH_KEY;
  let store: MemoryStore;
  let settings: EvaluationSettings;
  let logError: jest.SpiedFunction<typeof console.error>;
  const route = jest.fn<(messages: unknown[]) => Promise<RoutedResponse>>();

  /** Un intercepteur neuf à chaque appel : rien ne survit hors du stockage. */
  const run = (messages: unknown[], chatId = 'salon-a'): Promise<RoutedResponse> => {
    const vaults = new ConversationVaults(store);
    const interceptor = new EvaluationInterceptor({
      settings: () => settings,
      assertAllowed: () => Promise.resolve(),
      record: () => undefined,
      openVault: (sent, current) => vaults.open(sent, current),
    });
    return runInNewTrace('hive_main', chatId, () => interceptor.run(messages, {}, route));
  };
  const sentText = (): string => JSON.stringify(route.mock.lastCall?.[0]);
  const tokenSent = (shape: RegExp): string => shape.exec(sentText())?.[0] ?? 'aucun jeton';

  beforeEach(() => {
    process.env.EVALUATION_HASH_KEY = 'cle-de-test';
    store = new MemoryStore();
    settings = { mode: 'enforce', allowlist: [], secret_tools: ['execute_bash_command'] };
    route.mockReset().mockResolvedValue({ content: 'ok' });
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    if (initialKey === undefined) delete process.env.EVALUATION_HASH_KEY;
    else process.env.EVALUATION_HASH_KEY = initialKey;
  });

  it('garde le même jeton quand l’historique est raccourci', async () => {
    await run([user('jean@exemple.fr'), user(EMAIL)]);
    const [, second] = sentText().match(new RegExp(EMAIL_TOKEN, 'g')) ?? [];
    await run([user(EMAIL)]);
    expect(tokenSent(EMAIL_TOKEN)).toBe(second);
  });

  it('retrouve une donnée dont il ne reste que le jeton', async () => {
    await run([user(`password: ${LOGIN_CODE}`)]);
    const token = tokenSent(SECRET_TOKEN);
    route.mockResolvedValue({
      content: `Clé ${token}`,
      toolCalls: [toolCall('execute_bash_command', JSON.stringify({ command: `login ${token}` }))],
    });

    const served = await run([{ role: 'assistant', content: `J’ai noté ${token}` }]);
    expect(sentText()).toContain(token);
    expect(served.content).toBe(`Clé ${token}`);
    expect(served.toolCalls?.[0]?.function.arguments).toBe(`{"command":"login ${LOGIN_CODE}"}`);
  });

  it.each(['send_message', 'web_search'])('ne remet pas un secret à %s', async (name) => {
    settings = { ...settings, secret_tools: ['execute_bash_command', 'send_message'] };
    await run([user(`password: ${LOGIN_CODE} pour ${EMAIL}`)]);
    const args = JSON.stringify({ to: tokenSent(EMAIL_TOKEN), text: tokenSent(SECRET_TOKEN) });
    route.mockResolvedValue({ content: '', toolCalls: [toolCall(name, args)] });

    const served = await run([user(`password: ${LOGIN_CODE} pour ${EMAIL}`)]);
    expect(JSON.parse(served.toolCalls?.[0]?.function.arguments ?? '')).toEqual({
      to: EMAIL,
      text: tokenSent(SECRET_TOKEN),
    });
  });

  it('masque un secret remis à un outil quand il revient sans contexte', async () => {
    await run([user(`password: ${LOGIN_CODE}`)]);
    const token = tokenSent(SECRET_TOKEN);
    const args = JSON.stringify({ command: token });
    route.mockResolvedValue({ content: '', toolCalls: [toolCall('execute_bash_command', args)] });
    await run([user(`password: ${LOGIN_CODE}`)]);

    await run([{ role: 'tool', content: `connecté avec ${LOGIN_CODE} !` }]);
    expect(sentText()).toContain(`connecté avec ${token} !`);
  });

  it('n’accepte pas le jeton d’une autre conversation', async () => {
    await run([user(EMAIL)]);
    const token = tokenSent(EMAIL_TOKEN);
    route.mockResolvedValue({ content: token });

    const served = await run([user(`répète ${token}`)], 'salon-b');
    expect(sentText()).toContain(token.replace('[[HM_', '[[HM-'));
    expect(served.content).toBe(token);
    await run([user(EMAIL)], 'salon-b');
    expect(tokenSent(EMAIL_TOKEN)).not.toBe(token);
  });

  it('ne stocke que des valeurs chiffrées, pour la durée réglée', async () => {
    await run([user(`${EMAIL} password: ${LOGIN_CODE}`)]);
    const stored = JSON.stringify([...store.saved]);
    expect(store.saved.size).toBe(2);
    expect(stored).not.toContain(EMAIL);
    expect(stored).not.toContain(LOGIN_CODE);
    expect(stored).not.toContain('salon-a');
    expect(store.ttlSeconds).toBe(7 * DAY);

    settings = { ...settings, placeholder_ttl_days: 2 };
    await run([user(EMAIL)]);
    expect(store.ttlSeconds).toBe(2 * DAY);
  });

  it('refuse une valeur déplacée sous un autre jeton', async () => {
    await run([user(`${EMAIL} jean@exemple.fr`)]);
    const [[first, value], [second]] = [...store.saved] as [[string, string], [string, string]];
    store.saved.set(second, value);
    const token = second.slice(second.indexOf('[['));
    route.mockResolvedValue({ content: token });

    expect(first).not.toBe(second);
    expect((await run([user(token)])).content).toBe(token);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('Jetons non relus'));
  });

  it('sert l’appel masqué quand le stockage est en panne', async () => {
    store.load = () => Promise.reject(new Error('panne'));
    store.save = () => Promise.reject(new Error('panne'));
    await run([user(`[[HM_EMAIL_abc]] ${EMAIL}`)]);
    expect(sentText()).not.toContain(EMAIL);
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('Jetons non relus'));
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('Jetons non conservés'));
  });

  it('n’attend pas un stockage qui ne répond plus', async () => {
    jest.useFakeTimers();
    store.save = () => new Promise(() => undefined);
    const call = run([user(EMAIL)]);
    await jest.advanceTimersByTimeAsync(2000);
    expect((await call).content).toBe('ok');
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('trop lent'));
  });

  it('sans clé, numérote les jetons et ne stocke rien', async () => {
    delete process.env.EVALUATION_HASH_KEY;
    await run([user(EMAIL)]);
    expect(sentText()).toContain('[[HM_EMAIL_1]]');
    expect(store.saved.size).toBe(0);
  });
});

describe('redisVaultStore', () => {
  it('écrit chaque donnée avec sa durée et la relit', async () => {
    jest.spyOn(redis, 'isOpen', 'get').mockReturnValue(true);
    const set = jest.spyOn(redis, 'set').mockResolvedValue('OK');
    const get = jest.spyOn(redis, 'get').mockResolvedValue('scellé');
    await redisVaultStore.save(new Map([['vault:a', 'scellé']]), DAY);
    expect(set).toHaveBeenCalledWith('vault:a', 'scellé', { EX: DAY });
    expect(await redisVaultStore.load(['vault:a'])).toEqual(['scellé']);
    expect(get).toHaveBeenCalledWith('vault:a');
    jest.restoreAllMocks();
  });
});

describe('ReleasedSecrets', () => {
  it('cache un secret dans un texte, le plus long d’abord', () => {
    const released = new ReleasedSecrets();
    released.add('motdepasse');
    released.add('motdepasse-long');
    released.add('court');
    expect(released.hideIn('motdepasse-long motdepasse court')).toBe('[secret] [secret] court');
  });

  it('oublie le plus ancien au-delà de 500', () => {
    const released = new ReleasedSecrets();
    for (let rank = 0; rank <= 500; rank += 1) released.add(`secret-numero-${rank}`);
    expect(released.all()).toHaveLength(500);
    expect(released.all()).not.toContain('secret-numero-0');
  });
});

describe('toolsReceivingSecrets', () => {
  it('écarte un outil d’envoi, même configuré', () => {
    expect(toolsReceivingSecrets(['edit_file', 'send_message', 'send_email', 'use_tool'])).toEqual([
      'edit_file',
    ]);
    expect(toolsReceivingSecrets()).toEqual([]);
  });

  it.each([
    ['{"tool_name":"edit_file","args":{}}', true],
    ['{"tool_name":"send_message","args":{}}', false],
    ['{"args":{}}', false],
    ['illisible', false],
  ])('juge l’outil universel sur l’outil appelé : %s', (args, expected) => {
    expect(mayReceiveSecrets('use_tool', args, ['edit_file'])).toBe(expected);
  });
});

it('sans conversation, un jeton écrit d’avance reste neutralisé', () => {
  expect(new SensitiveVault().scrub('[[HM_SECRET_1]]')).toBe('[[HM-SECRET_1]]');
});
