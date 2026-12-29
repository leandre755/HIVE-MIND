import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createClient } from '@supabase/supabase-js';
import ws from 'ws';
import {
  EvaluationRepository,
  type EvaluationCallRecord,
  type EvaluationEventRecord,
} from '../../../services/evaluation/audit/EvaluationRepository.js';
import { safeReadFileSync } from '../../../utils/safeFs.js';

const RECORD: EvaluationCallRecord = {
  id: '6f1c1c5e-0f0a-4a53-9c3e-1f1d8c1b2a01',
  created_at: '2026-12-29T03:00:00.000Z',
  agent_id: 'system',
  trace_id: '6f1c1c5e-0f0a-4a53-9c3e-1f1d8c1b2a02',
  chat_ref: null,
  kind: 'chat',
  family: 'mistral',
  model: 'mistral-small-latest',
  status: 'success',
  latency_ms: 420,
  tokens_in: 12,
  tokens_out: 34,
  cost_usd: 0.000123,
  redactions: { PHONE: 1 },
  quality_issues: [],
  routing: null,
  prefix_hash: null,
  request_delta: [{ role: 'user', content: 'appelle [[HM_PHONE_1]]' }],
  response: { content: 'ok' },
  is_truncated: false,
};

interface ReceivedRequest {
  readonly method?: string;
  readonly url?: string;
  readonly body: string;
}

/** Vrai serveur HTTP : le comportement de la bibliothèque Supabase fait partie du test. */
describe('EvaluationRepository', () => {
  let answer: { status: number; body: string } | null = null;
  let received: ReceivedRequest[] = [];
  let repository: EvaluationRepository;

  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const { method, url } = request;
      received.push({ method, url, body: Buffer.concat(chunks).toString() });
      if (!answer) return;
      response.writeHead(answer.status, { 'content-type': 'application/json' });
      response.end(answer.body);
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    const client = createClient(`http://127.0.0.1:${port}`, 'dummy-local-key', {
      auth: { persistSession: false },
      realtime: { transport: ws as unknown as typeof globalThis.WebSocket },
    });
    repository = new EvaluationRepository(client, 300);
  });

  beforeEach(() => {
    answer = { status: 200, body: '[]' };
    received = [];
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('écrit un lot en une seule requête, sans altérer les lignes', async () => {
    answer = { status: 201, body: '' };
    const second = { ...RECORD, id: '6f1c1c5e-0f0a-4a53-9c3e-1f1d8c1b2a03' };
    await repository.insertCalls([RECORD, second]);

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'POST' });
    expect(received[0].url).toMatch(/^\/rest\/v1\/evaluation_calls\b/);
    expect(JSON.parse(received[0].body)).toEqual([RECORD, second]);
  });

  it('écrit les événements dans leur propre table', async () => {
    answer = { status: 201, body: '' };
    const event: EvaluationEventRecord = {
      id: RECORD.id,
      created_at: RECORD.created_at,
      agent_id: 'hive_main',
      trace_id: null,
      kind: 'tool_success',
      name: 'read_file',
      detail: null,
    };
    await repository.insertEvents([event]);
    expect(received[0].url).toMatch(/^\/rest\/v1\/evaluation_events\b/);
    expect(JSON.parse(received[0].body)).toEqual([event]);
  });

  it("n'envoie rien pour un lot vide", async () => {
    await repository.insertCalls([]);
    expect(received).toHaveLength(0);
  });

  it('accepte une clé qui peut lire la table', async () => {
    await expect(repository.verifyAccess()).resolves.toBeUndefined();
    // Une base sans la colonne `kind` refuserait ensuite chaque lot.
    expect(received[0].url).toContain('select=id%2Ckind');
  });

  it.each([
    [
      403,
      '{"code":"42501","message":"permission denied for table evaluation_calls"}',
      /SUPABASE_SERVICE_ROLE_KEY/,
    ],
    [404, '{"code":"PGRST205","message":"Could not find the table"}', /supabase_setup\.sql/],
    [401, '{"message":"Invalid API key"}', /clé est refusée/],
    [500, '', /HTTP 500/],
  ])('lève une erreur lisible sur une réponse %i', async (status, body, expected) => {
    answer = { status, body };
    await expect(repository.verifyAccess()).rejects.toThrow(expected);
    await expect(repository.insertCalls([RECORD])).rejects.toThrow(expected);
    await expect(repository.activeBlocks(new Date())).rejects.toThrow(expected);
  });

  it("abandonne une écriture qui ne répond pas, sans l'envoyer deux fois", async () => {
    answer = null;
    const startedAt = Date.now();
    await expect(repository.insertCalls([RECORD])).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(received).toHaveLength(1);
  });

  it('a exactement les colonnes de la table', () => {
    const script = safeReadFileSync('src/supabase/supabase_setup.sql', 'utf8').toString();
    const [, table = ''] = script.split('CREATE TABLE IF NOT EXISTS public.evaluation_calls (');
    const [definition] = table.split('\n);');
    const columns = definition
      .split('\n')
      .map((line) => /^ {2}([a-z_]+) /.exec(line)?.[1])
      .filter((name) => name !== undefined);
    expect(Object.keys(RECORD)).toEqual(columns);
  });
});
