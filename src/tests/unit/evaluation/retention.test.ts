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
import { safeReadFileSync } from '../../../utils/safeFs.js';

const database: { client: SupabaseClient | null } = { client: null };
jest.unstable_mockModule('../../../services/supabase.js', () => ({
  default: database,
  db: database,
  supabase: null,
}));

const { AppConfigSchema } = await import('../../../config/config.schema.js');
const { config } = await import('../../../config/index.js');
const { SchedulerHandler } = await import('../../../core/handlers/schedulerHandler.js');

const readJson = (path: string): unknown => JSON.parse(safeReadFileSync(path, 'utf8').toString());

/** Vrai serveur HTTP : la requête émise par la bibliothèque Supabase fait partie du test. */
describe('evaluationRetention', () => {
  const received: { url?: string; body: unknown }[] = [];
  let answer = { status: 200, body: '[{"emptied":4,"deleted":2}]' };
  let localClient: SupabaseClient;
  let log: jest.SpiedFunction<typeof console.log>;
  let logError: jest.SpiedFunction<typeof console.error>;

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      received.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(answer.body);
    });
  });
  const runJob = () => new SchedulerHandler().handleJob({ job: 'evaluationRetention' });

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
    received.length = 0;
    answer = { status: 200, body: '[{"emptied":4,"deleted":2}]' };
    database.client = localClient;
    config.app.evaluation = {
      mode: 'off',
      allowlist: [],
      retention: { content_days: 7, metadata_days: 90 },
    };
    log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('demande la purge avec les durées configurées et annonce le résultat', async () => {
    await runJob();
    expect(received).toEqual([
      {
        url: '/rest/v1/rpc/purge_evaluation_data',
        body: { content_days: 7, metadata_days: 90 },
      },
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('4 vidés, 2 supprimés'));
  });

  it('utilise 30 et 365 jours sans configuration', async () => {
    config.app.evaluation = undefined;
    await runJob();
    expect(received[0]?.body).toEqual({ content_days: 30, metadata_days: 365 });
  });

  it('n’interrompt pas le planificateur si la base refuse', async () => {
    answer = { status: 403, body: '{"code":"42501","message":"permission denied"}' };
    await expect(runJob()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith(
      expect.any(String),
      expect.stringContaining('SUPABASE_SERVICE_ROLE_KEY'),
    );
  });

  it('ne fait rien sans base configurée', async () => {
    database.client = null;
    await runJob();
    expect(received).toEqual([]);
    expect(logError).not.toHaveBeenCalled();
  });

  it.each(['src/config', 'src/config/defaults'])('%s planifie la tâche chaque jour', (folder) => {
    const { jobs } = readJson(`${folder}/scheduler.json`) as { jobs: { name: string }[] };
    expect(jobs.find(({ name }) => name === 'evaluationRetention')).toMatchObject({
      cron: '30 2 * * *',
      enabled: true,
    });
  });

  it.each([
    [30, 365, true],
    [30, 30, true],
    [30, 29, false],
    [0, 365, false],
  ])('durées %i et %i jours : valides = %s', (content_days, metadata_days, isValid) => {
    const base = readJson('src/config/config.json') as Record<string, unknown>;
    const candidate = { ...base, evaluation: { retention: { content_days, metadata_days } } };
    expect(AppConfigSchema.safeParse(candidate).success).toBe(isValid);
  });
});
