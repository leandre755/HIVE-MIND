import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.NODE_ENV = 'test';

const { botCore } = await import('../../../core/index.js');
const { InvalidCallCounter } = await import('../../../core/toolCalls.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { providerRouter } = await import('../../../providers/index.js');
const { ExplicitPlanner } = await import('../../../services/agentic/Planner.js');
const { releasedSecrets } = await import('../../../services/evaluation/armor/releasedSecrets.js');
const { SensitiveVault } = await import('../../../services/evaluation/armor/SensitiveVault.js');
const { workingMemory } = await import('../../../services/workingMemory.js');
const { safeMkdtempSync, safeRemoveDirectorySync } = await import('../../../utils/safeFs.js');
const { config } = await import('../../../config/index.js');
const { ActionEvaluator } = await import('../../../services/agentic/ActionEvaluator.js');

type Message = Record<string, unknown>;
type CoreAccess = {
  _optimizeHistory: (history: Message[]) => Message[];
  _compactHistory: (history: Message[], chatId: string) => Promise<Message[]>;
  _dispatchToolCallsBatch: (...args: unknown[]) => Promise<unknown>;
  _evaluateSentinelRules: (...args: unknown[]) => Promise<unknown>;
};
type PlannerAccess = {
  _validateStepResult: (result: unknown) => void;
  _replan: (plan: unknown, log: unknown, context: unknown) => Promise<unknown>;
};
const core = botCore as unknown as CoreAccess;

// Faux secrets assemblés à l'exécution : écrits en entier, ils déclencheraient le scan du dépôt.
const PASSWORD = ['faux', 'Mdp', 'Zq7', 'pLm2', 'Xv9k'].join('');
const QUOTED = ['Zq7"pL', '\\m2Xv9k', 'Ab3'].join('');
const START = PASSWORD.slice(0, 8);

const previousSandbox = process.env.HIVE_SANDBOX_DIR;
const previousEvaluation = config.app.evaluation;
let sandbox: string;

const masked = (text: string): string => new SensitiveVault().scrub(text);
/** Un texte qui met le secret à cheval sur le caractère `limit`. */
const straddling = (limit: number): string =>
  `${'.'.repeat(limit - 10)}${PASSWORD}${'.'.repeat(500)}`;

/** Un tour où le modèle appelle un outil avec le secret, et ce que la mémoire en garde. */
async function traceToolCall(args: string, output: string) {
  const prototype = Object.getPrototypeOf(botCore) as Record<string, unknown>;
  const services = {
    db: { logAction: async () => null },
    actionMemory: { pulseAction: async () => {} },
    agentMemory: { logAction: async () => null, hasRecentFailure: async () => ({}) },
  };
  for (const [name, service] of Object.entries(services)) {
    jest.spyOn(prototype, name, 'get').mockReturnValue(service);
  }
  jest.spyOn(core, '_evaluateSentinelRules').mockResolvedValue(null);
  jest.spyOn(pluginLoader, 'execute').mockResolvedValue({ llmOutput: output } as never);
  const used: { name: string; args_summary: string; result_summary: string }[] = [];
  const parameters = { type: 'object', properties: { value: { type: 'string' } } };
  const tool = { function: { name: 'login', parameters } };
  await core._dispatchToolCallsBatch(
    [{ id: 'appel-1', function: { name: 'login', arguments: args } }],
    undefined,
    [],
    [tool],
    new InvalidCallCounter(),
    2,
    'chat',
    { chatId: 'chat', sourceChannel: 'test' },
    {},
    'main',
    used,
    1,
  );
  return workingMemory.formatActionHistory([
    { timestamp: 0, turn: 1, user_query: 'q', tools_used: used, response_preview: 'r' },
  ]);
}

describe('secrets dans ce que l’historique garde', () => {
  beforeEach(() => {
    sandbox = safeMkdtempSync(join(tmpdir(), 'hive-history-'));
    process.env.HIVE_SANDBOX_DIR = sandbox;
    releasedSecrets.add(PASSWORD);
    config.app.evaluation = {
      ...previousEvaluation,
      mode: 'enforce',
      allowlist: [],
      retention: previousEvaluation?.retention ?? { content_days: 30, metadata_days: 365 },
    };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env.HIVE_SANDBOX_DIR = previousSandbox;
    config.app.evaluation = previousEvaluation;
    safeRemoveDirectorySync(sandbox);
  });

  it('ne laisse aucun début de secret dans un ancien résultat raccourci', () => {
    const history = [
      { role: 'system', content: 'Prompt système.' },
      { role: 'user', content: 'P'.repeat(26_000) },
      { role: 'tool', name: 'bash', content: straddling(2_000) },
      { role: 'assistant', content: 'Observation.' },
      { role: 'user', content: 'Suite' },
      { role: 'assistant', content: 'Fin' },
    ];

    const shortened = String(core._optimizeHistory(history)[2].content);

    expect(shortened).toContain('[TRONQUÉ: ');
    expect(masked(shortened)).not.toContain(START);
    // Le début gardé est plus court : un second passage ne doit pas recouper l'avis.
    expect(core._optimizeHistory(history)[2].content).toBe(shortened);
  });

  it('n’envoie au résumé aucune valeur que la réécriture en JSON rendrait méconnaissable', async () => {
    releasedSecrets.add(QUOTED);
    const named = ['autre', 'Val', 'Nb4', 'kRt8', 'Yw6h'].join('');
    const asked = ['demande', 'Val', 'Sd2', 'gHj7', 'Lq5m'].join('');
    const chat = jest.spyOn(providerRouter, 'chat').mockResolvedValue({ content: 'résumé' });
    const history = [
      { role: 'system', content: 'Prompt système.' },
      { role: 'user', content: 'P'.repeat(26_000) },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ function: { name: 'login', arguments: `{"password":"${asked}"}` } }],
      },
      { role: 'tool', name: 'bash', content: JSON.stringify({ url: QUOTED, token: named }) },
      { role: 'tool', name: 'api', content: JSON.stringify({ api_keys: [`${named}9`] }) },
      { role: 'assistant', content: 'Observation.' },
      { role: 'user', content: 'Suite' },
      { role: 'assistant', content: 'Fin' },
    ];

    await core._compactHistory(history, 'chat');

    const sent = masked(String((chat.mock.calls[0][0] as Message[])[0].content));
    expect(sent).toContain('[[HM_SECRET_');
    expect(sent).not.toContain('pL');
    expect(sent).not.toContain(named);
    expect(sent).not.toContain(asked);
  });

  it('écrit les paramètres et l’erreur d’une étape dans le journal sans secret reconnaissable', async () => {
    const param = ['param', 'Val', 'Fc8', 'dEr4', 'Zu1x'].join('');
    const failure = ['echec', 'Val', 'Vb3', 'nMk9', 'Po6i'].join('');
    const planner = new ExplicitPlanner() as unknown as PlannerAccess;
    const chat = jest.spyOn(providerRouter, 'chat').mockRejectedValue(new Error('hors ligne'));

    await planner._replan(
      {
        goal: 'but',
        steps: [{ id: 1, action: 'lire', tool: 'bash', params: { password: param } }],
      },
      {
        results: { 1: { error: true, detail: `token="${failure}"` } },
        completed: [],
        failed: [1],
      },
      { tools: [], chatId: 'chat', message: {} },
    );

    const sent = masked(String((chat.mock.calls[0][0] as Message[])[1].content));
    expect(sent).not.toContain(param);
    expect(sent).not.toContain(failure);
  });

  it.each([
    ['les arguments', `{"value":"${'.'.repeat(60)}${PASSWORD}"}`, 'ok'],
    ['le résultat', '{}', straddling(100)],
  ])('ne garde aucun début de secret en résumant %s d’un appel', async (_case, args, output) => {
    const remembered = await traceToolCall(args, output);

    expect(remembered).toContain('login(');
    expect(masked(remembered)).not.toContain(START);
  });

  it('coupe la sortie d’une commande en échec du planificateur sans entamer le secret', () => {
    const planner = new ExplicitPlanner() as unknown as PlannerAccess;
    const failed = { llmOutput: { exitCode: 1, stdout: straddling(500) } };

    let message = '';
    try {
      planner._validateStepResult(failed);
    } catch (error: unknown) {
      message = String(error);
    }

    expect(message).toContain('BASH EXIT CODE 1');
    expect(masked(message)).not.toContain(START);
  });

  it('coupe le journal envoyé à la replanification sans entamer le secret', async () => {
    const planner = new ExplicitPlanner() as unknown as PlannerAccess;
    const chat = jest.spyOn(providerRouter, 'chat').mockRejectedValue(new Error('hors ligne'));

    await planner._replan(
      { goal: 'but', steps: [{ id: 1, action: 'lire', tool: 'bash', params: {} }] },
      { results: { 1: { llmOutput: straddling(3_000) } }, completed: [], failed: [1] },
      { tools: [], chatId: 'chat', message: {} },
    );

    const prompt = String((chat.mock.calls[0][0] as Message[])[1].content);
    expect(prompt).toContain('[TRUNCATED]');
    expect(masked(prompt)).not.toContain(START);
  });

  it('note une action sans envoyer de secret au modèle évaluateur', async () => {
    const value = ['note', 'Val', 'Rf2', 'tYh8', 'Jk4n'].join('');
    const ask = jest
      .spyOn(providerRouter, 'callServiceRecipe')
      .mockResolvedValue({ content: '0.9' } as never);
    const evaluator = new ActionEvaluator() as unknown as {
      _assessResult: (action: unknown) => Promise<number>;
    };

    await evaluator._assessResult({
      tool: 'bash',
      params: {},
      result: { llmOutput: `password="${value}"` },
    });

    const [, messages] = ask.mock.calls[0] as unknown as [string, Message[]];
    const prompt = String(messages[1].content);
    expect(prompt).toContain('password');
    expect(masked(prompt)).not.toContain(value.slice(0, 8));
  });
});
