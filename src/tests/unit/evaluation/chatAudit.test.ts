import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import ws from 'ws';
import type { AdapterChatResult } from '../../../providers/types.js';
import type {
  EvaluationCallRecord,
  EvaluationEventRecord,
} from '../../../services/evaluation/audit/EvaluationRepository.js';
import type { EvaluationSettings } from '../../../services/evaluation/evaluationSettings.js';

const database: { client: SupabaseClient | null } = { client: null };
jest.unstable_mockModule('../../../services/supabase.js', () => ({
  default: database,
  db: database,
  supabase: null,
}));

const { config } = await import('../../../config/index.js');
const { eventBus, BotEvents } = await import('../../../core/events.js');
const { providerRouter } = await import('../../../providers/index.js');
const { runInNewTrace } = await import('../../../services/evaluation/agentContext.js');
const { auditTrail } = await import('../../../services/evaluation/audit/AuditTrail.js');
const { startEvaluation } = await import('../../../services/evaluation/startEvaluation.js');

const EMAIL = 'awa.diop@example.com';
const MESSAGES = [{ role: 'user', content: `Écris à ${EMAIL}` }];

type AdapterChat = (messages: unknown[]) => Promise<AdapterChatResult>;
const router = providerRouter as unknown as {
  adapters: Map<string, { chat: AdapterChat }>;
  isAvailable: (family: string) => boolean;
};

/** Vrai routeur et vrai serveur HTTP : seuls les fournisseurs sont simulés. */
describe('chat() audité', () => {
  const calls: EvaluationCallRecord[] = [];
  const events: EvaluationEventRecord[] = [];
  let status = 200;
  let localClient: SupabaseClient;
  let log: jest.SpiedFunction<typeof console.log>;
  let warn: jest.SpiedFunction<typeof console.warn>;
  let logError: jest.SpiedFunction<typeof console.error>;
  const failing = jest.fn<AdapterChat>();
  const answering = jest.fn<AdapterChat>();
  const adaptersBefore = new Map(router.adapters);
  const hashKeyBefore = process.env.EVALUATION_HASH_KEY;
  const FAMILIES = ['groq', 'mistral'] as const;

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method === 'POST') {
        const rows: unknown = JSON.parse(Buffer.concat(chunks).toString());
        if (request.url?.includes('evaluation_calls')) {
          calls.push(...(rows as EvaluationCallRecord[]));
        } else events.push(...(rows as EvaluationEventRecord[]));
      }
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(status === 200 ? '[]' : '{"message":"refus","code":"42501"}');
    });
  });

  const useMode = (mode: EvaluationSettings['mode']) => {
    const retention = { content_days: 30, metadata_days: 365 };
    jest.replaceProperty(config.app, 'evaluation', { mode, allowlist: [], retention });
  };

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    localClient = createClient(`http://127.0.0.1:${port}`, 'dummy-local-key', {
      auth: { persistSession: false },
      realtime: { transport: ws as unknown as typeof globalThis.WebSocket },
    });
  });

  beforeEach(() => {
    calls.length = 0;
    events.length = 0;
    status = 200;
    database.client = localClient;
    process.env.EVALUATION_HASH_KEY = 'cle-de-test';
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    failing.mockReset().mockRejectedValue(new Error('panne'));
    answering.mockReset().mockResolvedValue({ content: 'fait' });
    router.adapters.set(FAMILIES[0], { chat: failing });
    router.adapters.set(FAMILIES[1], { chat: answering });
    jest
      .spyOn(router, 'isAvailable')
      .mockImplementation((family) => (FAMILIES as readonly string[]).includes(family));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    router.adapters.clear();
    for (const [family, adapter] of adaptersBefore) router.adapters.set(family, adapter);
    if (hashKeyBefore === undefined) delete process.env.EVALUATION_HASH_KEY;
    else process.env.EVALUATION_HASH_KEY = hashKeyBefore;
    eventBus.removeAllListeners();
    server.closeAllConnections();
    server.close();
  });

  it('reste éteint sans configuration', async () => {
    jest.replaceProperty(config.app, 'evaluation', undefined);
    await startEvaluation();
    await providerRouter.chat(MESSAGES, { family: FAMILIES[1] });
    expect(answering.mock.calls[0]?.[0]).toBe(MESSAGES);
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('[Audit]'));
  });

  it('démarre sans audit quand Supabase est absent ou refuse l’accès', async () => {
    useMode('observe');
    database.client = null;
    await startEvaluation();
    expect(logError).toHaveBeenCalledWith('[Audit] Désactivé : Supabase non configuré.');

    logError.mockClear();
    database.client = localClient;
    status = 403;
    await startEvaluation();
    expect(logError).toHaveBeenLastCalledWith(expect.stringContaining('[Audit] Désactivé'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Actif'));
  });

  it('n’écrit qu’une ligne quand la famille demandée échoue puis qu’une autre répond', async () => {
    useMode('enforce');
    await startEvaluation();
    expect(log).toHaveBeenCalledWith('[Audit] Actif en mode enforce.');
    expect(warn).not.toHaveBeenCalled();
    const placeholder = /\[\[HM_EMAIL_[0-9a-f]{12}\]\]/;
    answering.mockImplementation(async (sent) => ({
      content: `Envoyé à ${placeholder.exec(JSON.stringify(sent))?.[0]}`,
      usage: { prompt_tokens: 1_000, completion_tokens: 100 },
    }));

    const response = await runInNewTrace('hive_main', '221770000000@s.whatsapp.net', () =>
      providerRouter.chat(MESSAGES, { family: FAMILIES[0] }),
    );
    await auditTrail.close();

    expect(failing).toHaveBeenCalled();
    expect(answering).toHaveBeenCalledTimes(1);
    expect(JSON.stringify([failing.mock.calls, answering.mock.calls])).not.toContain(EMAIL);
    expect(response.content).toBe(`Envoyé à ${EMAIL}`);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      agent_id: 'hive_main',
      status: 'success',
      family: FAMILIES[1],
      tokens_in: 1_000,
      tokens_out: 100,
      redactions: { EMAIL: 1 },
      request_delta: [{ role: 'user', content: expect.stringMatching(placeholder) }],
      response: { content: expect.stringMatching(placeholder) },
    });
    expect(calls[0]?.chat_ref).toMatch(/^[0-9a-f]{64}$/);
    expect(calls[0]?.cost_usd).toBeGreaterThan(0);
  });

  it('signale une clé d’empreinte absente', async () => {
    useMode('observe');
    eventBus.removeAllListeners();
    delete process.env.EVALUATION_HASH_KEY;
    await startEvaluation();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EVALUATION_HASH_KEY absente'));
  });

  it('enregistre le résultat d’un outil, message d’erreur masqué', async () => {
    eventBus.publish(BotEvents.PLUGIN_ERROR, {
      name: 'send_mail',
      error: new Error(`${EMAIL} introuvable`),
    });
    await auditTrail.close();
    expect(events).toMatchObject([
      { kind: 'tool_failure', name: 'send_mail', detail: '[[HM_EMAIL_1]] introuvable' },
    ]);
  });
});
