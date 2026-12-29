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
import type { AgentWindowStats } from '../../../services/evaluation/governance/assessAgent.js';
import { safeReadFileSync } from '../../../utils/safeFs.js';

const database: { client: SupabaseClient | null } = { client: null };
jest.unstable_mockModule('../../../services/supabase.js', () => ({
  default: database,
  db: database,
  supabase: null,
}));

const { SchedulerHandler } = await import('../../../core/handlers/schedulerHandler.js');
const { auditTrail } = await import('../../../services/evaluation/audit/AuditTrail.js');
const { EvaluationRepository } =
  await import('../../../services/evaluation/audit/EvaluationRepository.js');
const { assessAgent } = await import('../../../services/evaluation/governance/assessAgent.js');
const { assessAllAgents, describeAssessment } =
  await import('../../../services/evaluation/governance/GovernanceJob.js');

const HEALTHY: AgentWindowStats = {
  agent_id: 'hive_main',
  calls: 100,
  failed_calls: 0,
  rejected_responses: 0,
  secret_leaks: 0,
  tool_runs: 100,
  failed_tool_runs: 0,
  out_of_topology_tools: 0,
};

describe('assessAgent', () => {
  it('note 100 un agent sans anomalie', () => {
    expect(assessAgent(HEALTHY)).toEqual({
      agent_id: 'hive_main',
      severity: 'ok',
      score: 100,
      anomalies: [],
    });
  });

  it.each([
    ['failed_calls', 14, 'ok'],
    ['failed_calls', 15, 'warning'],
    ['failed_calls', 40, 'critical'],
    ['rejected_responses', 9, 'ok'],
    ['rejected_responses', 10, 'warning'],
    ['rejected_responses', 30, 'critical'],
    ['failed_tool_runs', 24, 'ok'],
    ['failed_tool_runs', 25, 'warning'],
    ['failed_tool_runs', 50, 'critical'],
    ['out_of_topology_tools', 1, 'critical'],
    ['secret_leaks', 1, 'critical'],
  ])('%s = %i sur 100 : %s', (field, value, expected) => {
    expect(assessAgent({ ...HEALTHY, [field]: value }).severity).toBe(expected);
  });

  it('ne juge pas un taux sous 20 mesures, mais signale une fuite', () => {
    const few = { ...HEALTHY, calls: 19, failed_calls: 19, tool_runs: 0 };
    expect(assessAgent(few)).toMatchObject({ severity: 'ok', score: null });
    expect(assessAgent({ ...few, secret_leaks: 1 }).severity).toBe('critical');
  });

  it('un seul outil en échec ne fait pas tomber le score à zéro', () => {
    expect(assessAgent({ ...HEALTHY, tool_runs: 1, failed_tool_runs: 1 }).score).toBe(100);
  });

  it('cumule les taux dans le score', () => {
    const { score } = assessAgent({ ...HEALTHY, failed_calls: 50, failed_tool_runs: 50 });
    expect(score).toBe(25);
  });
});

/** Vrai serveur HTTP : les requêtes émises par la bibliothèque Supabase font partie du test. */
describe('agentGovernance', () => {
  const received: { url: string; prefer?: string; body: unknown }[] = [];
  let failingPath = 'aucun';
  let client: SupabaseClient;
  let warn: jest.SpiedFunction<typeof console.warn>;
  let logError: jest.SpiedFunction<typeof console.error>;
  const STATS = [HEALTHY, { ...HEALTHY, agent_id: 'fuite', secret_leaks: 2 }];

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = request.url ?? '';
      const prefer = request.headers.prefer?.toString();
      received.push({ url, prefer, body: JSON.parse(Buffer.concat(chunks).toString()) });
      const isRefused = url.includes(failingPath);
      response.writeHead(isRefused ? 403 : 200, { 'content-type': 'application/json' });
      response.end(isRefused ? '{"code":"42501","message":"refus"}' : JSON.stringify(STATS));
    });
  });
  const runJob = () => new SchedulerHandler().handleJob({ job: 'agentGovernance' });

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    client = createClient(`http://127.0.0.1:${port}`, 'dummy-local-key', {
      auth: { persistSession: false },
      realtime: { transport: ws as unknown as typeof globalThis.WebSocket },
    });
  });

  beforeEach(() => {
    received.length = 0;
    failingPath = 'aucun';
    database.client = client;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('note les 24 dernières heures entières et garde une note déjà écrite', async () => {
    const store = new EvaluationRepository(client);
    const flagged = await assessAllAgents(store, new Date('2026-01-02T10:05:42.000Z'));
    const window = {
      window_start: '2026-01-01T10:00:00.000Z',
      window_end: '2026-01-02T10:00:00.000Z',
    };
    expect(received[0]).toMatchObject({
      url: '/rest/v1/rpc/evaluation_agent_stats',
      body: window,
    });
    expect(received[1]?.url).toContain('on_conflict=agent_id%2Cwindow_start');
    expect(received[1]?.prefer).toContain('resolution=ignore-duplicates');
    expect(received[1]?.body).toMatchObject([
      { agent_id: 'hive_main', severity: 'ok', score: 100, ...window },
      { agent_id: 'fuite', severity: 'critical', ...window },
    ]);
    expect(flagged.map(({ agent_id }) => agent_id)).toEqual(['fuite']);
  });

  it('n’écrit rien quand aucun agent n’a travaillé', async () => {
    const insertScores = new EvaluationRepository(client).insertScores([]);
    await expect(insertScores).resolves.toBeUndefined();
    expect(received).toEqual([]);
  });

  it('signale l’agent en anomalie et un audit incomplet', async () => {
    jest.spyOn(auditTrail, 'lostRecords', 'get').mockReturnValue(3);
    await runJob();
    expect(warn.mock.calls.flat()).toEqual([
      '[Gouvernance] fuite : critical, score 100 (secret_leak = 2)',
      '[Gouvernance] Audit incomplet : 3 ligne(s) perdue(s) depuis le démarrage.',
    ]);
  });

  it('dit que le score est inconnu quand il l’est', () => {
    const few = assessAgent({ ...HEALTHY, calls: 1, secret_leaks: 1 });
    expect(describeAssessment(few)).toContain('score inconnu');
  });

  it.each(['evaluation_agent_stats', 'evaluation_scores'])(
    'n’interrompt pas le planificateur si %s est refusé',
    async (path) => {
      failingPath = path;
      await expect(runJob()).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('SUPABASE_SERVICE_ROLE_KEY'),
      );
    },
  );

  it('ne fait rien sans base configurée', async () => {
    database.client = null;
    await runJob();
    expect(received).toEqual([]);
  });

  it.each(['src/config', 'src/config/defaults'])('%s planifie la tâche chaque heure', (folder) => {
    const file = safeReadFileSync(`${folder}/scheduler.json`, 'utf8').toString();
    const { jobs } = JSON.parse(file) as { jobs: { name: string }[] };
    expect(jobs.find(({ name }) => name === 'agentGovernance')).toMatchObject({
      cron: '5 * * * *',
      enabled: true,
    });
  });
});
