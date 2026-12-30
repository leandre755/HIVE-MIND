import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { AuditedCall } from '../../../services/evaluation/audit/buildCallRecord.js';
import type { LiveSession } from '../../../services/evaluation/guardLiveSession.js';

const { config } = await import('../../../config/index.js');
const { journalGenerator } =
  await import('../../../plugins/tools/daily_pulse/journal_generator.js');
const tts = await import('../../../providers/geminiLive.js');
const { GeminiLiveProvider } = await import('../../../services/audio/geminiLiveProvider.js');
const { runInNewTrace } = await import('../../../services/evaluation/agentContext.js');
const { auditTrail } = await import('../../../services/evaluation/audit/AuditTrail.js');
const { conversationVaults } =
  await import('../../../services/evaluation/armor/ConversationVaults.js');
const { redisVaultStore } = await import('../../../services/evaluation/armor/redisVaultStore.js');
const { SensitiveVault } = await import('../../../services/evaluation/armor/SensitiveVault.js');
const { agentBlockGate } =
  await import('../../../services/evaluation/governance/AgentBlockGate.js');
const { guardLiveSession } = await import('../../../services/evaluation/guardLiveSession.js');

const EMAIL = 'awa.diop@example.com';
const SECRET = `sk-${'a1B2c3D4'.repeat(5)}`;
const PROMPT = `Utilisatrice : ${EMAIL}, clé ${SECRET}`;
const TOKENS = { to: '[[HM_EMAIL_1]]', key: '[[HM_SECRET_1]]' };

const recorded: AuditedCall[] = [];
const executeTool = jest.fn<LiveSession['executeTool']>();
let isAllowed: jest.SpiedFunction<typeof agentBlockGate.assertCurrentAgentAllowed>;

const useMode = (mode: 'off' | 'observe' | 'enforce', secret_tools: string[] = []) => {
  const retention = { content_days: 30, metadata_days: 365 };
  jest.replaceProperty(config.app, 'evaluation', { mode, allowlist: [], secret_tools, retention });
};
const breakMasking = () =>
  jest.spyOn(SensitiveVault.prototype, 'scrub').mockImplementation(() => {
    throw new Error('panne');
  });
/** Une session où le modèle appelle `login`, puis répond. */
const talk = async (args: Record<string, unknown>, transcribedText: string | null = null) => {
  let sent: unknown[] = [];
  const open = async (session: LiveSession) => {
    const result = await session.executeTool('login', args);
    sent = [session.systemPrompt, result];
    return { transcribedText };
  };
  const answer = await guardLiveSession('live', { systemPrompt: PROMPT, executeTool }, open);
  return { sent, answer: answer.transcribedText };
};

beforeEach(() => {
  recorded.length = 0;
  executeTool.mockReset().mockResolvedValue({ to: EMAIL, api_key: 'cle1'.repeat(5) });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(auditTrail, 'record').mockImplementation((call) => void recorded.push(call));
  isAllowed = jest.spyOn(agentBlockGate, 'assertCurrentAgentAllowed').mockResolvedValue(undefined);
});
afterEach(() => {
  expect(JSON.stringify(recorded)).not.toMatch(/awa\.diop|sk-a1B2|HM_/);
  jest.restoreAllMocks();
});

describe('session Gemini Live', () => {
  it('en `enforce`, masque l’envoi et rend les vraies valeurs à l’outil autorisé', async () => {
    useMode('enforce', ['login']);
    const { sent, answer } = await talk(TOKENS, `${TOKENS.to} ${TOKENS.key}`);
    expect(sent[0]).toMatch(
      /^Text such as .*\nUtilisatrice : \[\[HM_EMAIL_1]], clé \[\[HM_SECRET_1]]$/,
    );
    expect(sent[1]).toEqual({ to: TOKENS.to, api_key: '[[HM_SECRET_2]]' });
    expect(executeTool).toHaveBeenCalledWith('login', { to: EMAIL, key: SECRET });
    expect(answer).toBe(`${EMAIL} ${TOKENS.key}`);
    const redactions = { EMAIL: 1, SECRET: 2 };
    expect(recorded).toMatchObject([{ kind: 'speech', model: 'live', redactions }]);
  });

  it('en `enforce`, garde le secret hors des autres outils et masque leurs erreurs', async () => {
    useMode('enforce');
    executeTool.mockRejectedValueOnce(new Error(`refus pour ${EMAIL}`));
    expect((await talk(TOKENS)).sent[1]).toEqual({ error: `refus pour ${TOKENS.to}` });
    expect(executeTool).toHaveBeenCalledWith('login', { to: EMAIL, key: TOKENS.key });
    executeTool.mockResolvedValueOnce({ to: EMAIL, total: 1n });
    expect((await talk({})).sent[1]).toMatchObject({ error: 'MASKING_FAILED' });
    expect(recorded.at(-1)?.qualityIssues).toEqual(['masking_failed']);
    breakMasking();
    await expect(talk({})).rejects.toThrow('MASKING_FAILED');
    expect(executeTool).toHaveBeenCalledTimes(2);
  });

  it('en `enforce`, garde utilisable un ancien jeton cité par un outil', async () => {
    useMode('enforce', ['login']);
    jest.replaceProperty(process, 'env', { ...process.env, EVALUATION_HASH_KEY: 'cle-de-test' });
    const stored = new Map<string, string>();
    const load = async (keys: readonly string[]) => keys.map((key) => stored.get(key) ?? null);
    jest.spyOn(redisVaultStore, 'load').mockImplementation(load);
    jest.spyOn(redisVaultStore, 'save').mockImplementation(async (entries) => {
      entries.forEach((value, key) => stored.set(key, value));
    });
    await runInNewTrace('hive_main', 'salon', async () => {
      const earlier = await conversationVaults.open([], { mode: 'enforce', allowlist: [] });
      const token = earlier.vault.scrub('moussa@example.org');
      await earlier.keep();
      executeTool.mockResolvedValue({ souvenir: token });
      await guardLiveSession('live', { executeTool }, async (live) => {
        expect(await live.executeTool('memoire', {})).toEqual({ souvenir: token });
        await live.executeTool('login', { to: token });
        return { transcribedText: null };
      });
      expect(executeTool).toHaveBeenLastCalledWith('login', { to: 'moussa@example.org' });
    });
  });

  it('en `observe`, envoie l’original et compte les données, erreurs comprises', async () => {
    useMode('observe');
    executeTool.mockRejectedValue(new Error('refus pour moussa@example.org'));
    const { sent, answer } = await talk(TOKENS, TOKENS.to);
    expect(sent).toEqual([PROMPT, { error: 'refus pour moussa@example.org' }]);
    expect(answer).toBe(TOKENS.to);
    expect(recorded).toMatchObject([{ status: 'success', redactions: { EMAIL: 2, SECRET: 1 } }]);
    breakMasking();
    expect((await talk({})).sent[0]).toBe(PROMPT);
    expect(recorded.at(-1)?.qualityIssues).toEqual(['masking_failed']);
  });

  it.each([
    ['off', []],
    ['observe', ['failure', 'blocked']],
    ['enforce', ['failure', 'blocked']],
  ] as const)('en `%s`, audite un échec et refuse un agent suspendu', async (mode, statuses) => {
    useMode(mode);
    const open = jest.fn((_session: LiveSession) => Promise.reject(new Error('coupure')));
    const original = { systemPrompt: PROMPT, executeTool };
    await expect(guardLiveSession('live', original, open)).rejects.toThrow('coupure');
    if (mode === 'off') expect(open.mock.calls[0]?.[0]).toBe(original);
    isAllowed.mockRejectedValue(new Error('AGENT_BLOCKED'));
    await expect(guardLiveSession('live', original, open)).rejects.toThrow('AGENT_BLOCKED');
    expect(open).toHaveBeenCalledTimes(1);
    expect(recorded.map(({ status }) => status)).toEqual(statuses);
  });

  it('donne à chaque session simultanée ses propres outils', async () => {
    const live = GeminiLiveProvider.prototype;
    jest.spyOn(live, 'connect').mockResolvedValue(undefined);
    jest.spyOn(live, 'sendAudio').mockResolvedValue(undefined);
    jest.spyOn(live, 'waitForResponse').mockImplementation(async function (this: typeof live) {
      await this.toolExecutor?.('login', {});
      return { audioFile: null, transcribedText: null, toolCalls: [] };
    });
    const executors = [jest.fn(async () => ({})), jest.fn(async () => ({}))];
    const shared = new GeminiLiveProvider({ apiKey: 'cle', model: 'live' });
    const audioBuffer = Buffer.alloc(0);
    await Promise.all(
      executors.map((toolExecutor) => shared.processAudioWithTools({ audioBuffer, toolExecutor })),
    );
    expect(executors.map((executor) => executor.mock.calls.length)).toEqual([1, 1]);
  });

  it('audite la lecture du journal vocal', async () => {
    useMode('enforce');
    jest.replaceProperty(process, 'env', { ...process.env, GEMINI_KEY: 'cle-de-test' });
    const speak = jest.spyOn(tts.GeminiLiveProvider.prototype, 'textToSpeech');
    speak.mockRejectedValue(new Error('coupure'));
    expect(await journalGenerator.produceAudio('Bonjour')).toBeNull();
    expect(recorded).toMatchObject([{ kind: 'speech', family: 'gemini', status: 'failure' }]);
  });
});
