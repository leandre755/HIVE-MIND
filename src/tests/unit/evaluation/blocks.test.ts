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
import { runAsAgent } from '../../../services/evaluation/agentContext.js';
import type {
  ActiveBlock,
  AgentBlockRecord,
} from '../../../services/evaluation/audit/EvaluationRepository.js';
import type { AgentAssessment } from '../../../services/evaluation/governance/assessAgent.js';

const database: { client: SupabaseClient | null } = { client: null };
jest.unstable_mockModule('../../../services/supabase.js', () => ({
  default: database,
  db: database,
  supabase: null,
}));

const { SchedulerHandler } = await import('../../../core/handlers/schedulerHandler.js');
const { permissionManager } = await import('../../../core/security/PermissionManager.js');
const { providerRouter } = await import('../../../providers/index.js');
const { AgentBlockedError, AgentBlockGate, agentBlockGate } =
  await import('../../../services/evaluation/governance/AgentBlockGate.js');
const { BlockRequests } = await import('../../../services/evaluation/governance/BlockRequests.js');

const HOUR_MS = 3_600_000;
const NOW = Date.parse('2026-12-29T06:00:00.000Z');
const blockUntil = (time: number, agent_id = 'fautif'): ActiveBlock => ({
  agent_id,
  expires_at: new Date(time).toISOString(),
});
const CRITICAL: AgentAssessment = {
  agent_id: 'fautif',
  severity: 'critical',
  score: 20,
  anomalies: [
    { code: 'secret_leak', severity: 'critical', value: 1 },
    { code: 'failure_rate', severity: 'warning', value: 0.2 },
  ],
};

let logError: jest.SpiedFunction<typeof console.error>;
beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('AgentBlockGate', () => {
  const load = jest.fn<(now: Date) => Promise<readonly ActiveBlock[]>>();
  let gate: InstanceType<typeof AgentBlockGate>;
  const call = (agent: string, now = NOW) =>
    runAsAgent(agent, () => gate.assertCurrentAgentAllowed(now));

  beforeEach(() => {
    load.mockReset().mockResolvedValue([blockUntil(NOW + HOUR_MS)]);
    gate = new AgentBlockGate(load);
  });

  it('refuse l’agent suspendu dès le premier appel, et lui seul', async () => {
    await expect(call('fautif')).rejects.toThrow(AgentBlockedError);
    await expect(call('autre')).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('ne lit même pas la base pour `system`', async () => {
    load.mockResolvedValue([blockUntil(NOW + HOUR_MS, 'system')]);
    await expect(call('system')).resolves.toBeUndefined();
    expect(load).not.toHaveBeenCalled();
  });

  it('laisse passer l’agent à l’expiration, même sans relecture', async () => {
    load.mockResolvedValue([blockUntil(NOW + 10_000), blockUntil(NOW + 5_000)]);
    await expect(call('fautif', NOW + 9_999)).rejects.toThrow('AGENT_BLOCKED');
    await expect(call('fautif', NOW + 10_000)).resolves.toBeUndefined();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('relit l’état après 30 s, sans faire attendre l’appel', async () => {
    await call('autre');
    const releases: ((blocks: ActiveBlock[]) => void)[] = [];
    load.mockReturnValue(new Promise((resolve) => releases.push(resolve)));
    await call('autre', NOW + 29_999);
    expect(load).toHaveBeenCalledTimes(1);
    await expect(call('fautif', NOW + 30_000)).rejects.toThrow('AGENT_BLOCKED');
    expect(load).toHaveBeenCalledTimes(2);
    releases[0]([]);
    await gate.refresh();
    await expect(call('fautif', NOW + 30_001)).resolves.toBeUndefined();
  });

  it('garde l’état connu quand la base ne répond plus', async () => {
    await call('autre');
    load.mockRejectedValue(new Error('injoignable'));
    await gate.refresh(NOW + 30_000);
    await expect(call('fautif', NOW + 30_001)).rejects.toThrow('AGENT_BLOCKED');
    expect(logError).toHaveBeenCalledWith(expect.stringContaining('injoignable'));
  });

  it('ne coupe pas les agents si la base est injoignable au démarrage', async () => {
    load.mockRejectedValue(new Error('injoignable'));
    await expect(call('fautif')).resolves.toBeUndefined();
  });
});

describe('BlockRequests', () => {
  const insertBlock = jest.fn<(record: AgentBlockRecord) => Promise<void>>();
  const isBlocked = jest.fn<(agentId: string) => boolean>();
  const refresh = jest.fn<() => Promise<void>>();
  const ask = jest.fn<(question: string) => Promise<{ granted: boolean }>>();
  let requests: InstanceType<typeof BlockRequests>;
  const propose = (assessment = CRITICAL) =>
    requests.propose(assessment, { store: { insertBlock }, gate: { isBlocked, refresh }, ask });

  beforeEach(() => {
    insertBlock.mockReset().mockResolvedValue(undefined);
    isBlocked.mockReset().mockReturnValue(false);
    refresh.mockReset().mockResolvedValue(undefined);
    ask.mockReset().mockResolvedValue({ granted: true });
    requests = new BlockRequests();
  });

  it('suspend pour 24 h après accord, puis relit l’état', async () => {
    const before = Date.now();
    await propose();
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("l'agent fautif pendant 24 h"));
    const record = insertBlock.mock.calls[0]?.[0];
    expect(record).toMatchObject({ agent_id: 'fautif', reason: 'secret_leak' });
    const duration = Date.parse(record?.expires_at ?? '') - before;
    expect(duration).toBeGreaterThanOrEqual(24 * HOUR_MS);
    expect(duration).toBeLessThan(24 * HOUR_MS + 5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('un refus ou un silence ne bloque rien, et vaut 24 h pour cette anomalie', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
    ask.mockResolvedValue({ granted: false });
    await propose();
    clock.mockReturnValue(NOW + 24 * HOUR_MS - 1);
    await propose();
    expect(ask).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(NOW + 24 * HOUR_MS);
    await propose();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(insertBlock).not.toHaveBeenCalled();
  });

  it('demande quand même pour une autre anomalie', async () => {
    ask.mockResolvedValue({ granted: false });
    await propose();
    const other = { code: 'out_of_topology_tool', severity: 'critical', value: 1 } as const;
    await propose({ ...CRITICAL, anomalies: [...CRITICAL.anomalies, other] });
    expect(ask.mock.calls[1]?.[0]).toContain('critiques : out_of_topology_tool.');
  });

  it('n’envoie qu’une demande à la fois par agent', async () => {
    const answers: ((result: { granted: boolean }) => void)[] = [];
    ask.mockReturnValue(new Promise((resolve) => answers.push(resolve)));
    const first = propose();
    await propose();
    answers[0]({ granted: false });
    await first;
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['`system`', { ...CRITICAL, agent_id: 'system' }, false],
    ['un agent déjà suspendu', CRITICAL, true],
    ['un simple avertissement', { ...CRITICAL, anomalies: CRITICAL.anomalies.slice(1) }, false],
  ])('ne demande rien pour %s', async (_case, assessment, alreadyBlocked) => {
    isBlocked.mockReturnValue(alreadyBlocked);
    await propose(assessment);
    expect(ask).not.toHaveBeenCalled();
  });

  it('signale une suspension impossible à enregistrer', async () => {
    insertBlock.mockRejectedValue(new Error('refus'));
    await expect(propose()).resolves.toBeUndefined();
    expect(logError).toHaveBeenCalledWith('[Gouvernance] fautif non suspendu : refus');
  });
});

/** Vrai serveur HTTP : de la note critique au refus de l'appel suivant. */
describe('de l’alerte au blocage', () => {
  const blocks: AgentBlockRecord[] = [];
  const urls: string[] = [];
  const hubBefore = process.env.SECURITY_HUB_ID;
  const stats = { calls: 1, failed_calls: 0, rejected_responses: 0, secret_leaks: 1 };
  const tools = { tool_runs: 0, failed_tool_runs: 0, out_of_topology_tools: 0 };

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const url = decodeURIComponent(request.url ?? '');
      urls.push(url);
      let rows: unknown = [];
      if (url.includes('evaluation_agent_stats'))
        rows = [{ agent_id: 'fautif', ...stats, ...tools }];
      if (url.includes('/agent_blocks')) {
        if (request.method === 'POST') {
          blocks.push(...(JSON.parse(Buffer.concat(chunks).toString()) as AgentBlockRecord[]));
        }
        rows = blocks;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(rows));
    });
  });
  const runJob = () => new SchedulerHandler().handleJob({ job: 'agentGovernance' });

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    database.client = createClient(`http://127.0.0.1:${port}`, 'dummy-local-key', {
      auth: { persistSession: false },
      realtime: { transport: ws as unknown as typeof globalThis.WebSocket },
    });
  });
  afterAll(() => {
    if (hubBefore === undefined) delete process.env.SECURITY_HUB_ID;
    else process.env.SECURITY_HUB_ID = hubBefore;
    server.closeAllConnections();
    server.close();
  });

  it('sans salon de sécurité, ne demande rien à personne', async () => {
    delete process.env.SECURITY_HUB_ID;
    const ask = jest.spyOn(permissionManager, 'askPermission');
    await runJob();
    expect(ask).not.toHaveBeenCalled();
  });

  it('demande au salon, enregistre l’accord et refuse l’appel suivant', async () => {
    process.env.SECURITY_HUB_ID = 'salon';
    const ask = jest.spyOn(permissionManager, 'askPermission').mockResolvedValue({ granted: true });
    const refreshed = jest.spyOn(agentBlockGate, 'refresh');
    await runJob();
    for (let turn = 0; turn < 200 && refreshed.mock.calls.length < 2; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await agentBlockGate.refresh();

    expect(ask).toHaveBeenCalledWith('salon', expect.stringContaining('fautif'), 'whatsapp');
    expect(blocks).toMatchObject([{ agent_id: 'fautif', reason: 'secret_leak' }]);
    expect(urls.at(-1)).toMatch(/lifted_at=is\.null&expires_at=gt\./);
    await expect(runAsAgent('fautif', () => providerRouter.chat([]))).rejects.toThrow(
      AgentBlockedError,
    );
  });

  it('sans base configurée, ne bloque personne', async () => {
    database.client = null;
    await agentBlockGate.refresh();
    expect(agentBlockGate.isBlocked('fautif')).toBe(false);
  });
});
