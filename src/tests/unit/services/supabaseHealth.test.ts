import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../../services/supabase.js';

/** Vrai serveur HTTP : le comportement de la bibliothèque Supabase fait partie du test. */
describe('db.checkHealth', () => {
  let answer = { status: 200, body: '[]' };
  const server = createServer((request, response) => {
    response.writeHead(answer.status, {
      'content-type': 'application/json',
      'content-range': '0-0/7',
    });
    response.end(request.method === 'HEAD' ? undefined : answer.body);
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    db.reinit(`http://127.0.0.1:${port}`, 'dummy-local-key');
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it('reports a working database', async () => {
    answer = { status: 200, body: '[{"id":"1"}]' };
    expect(await db.checkHealth()).toMatchObject({ status: 'connected', userCount: 7 });
  });

  it.each([
    [401, '{"message":"Invalid API key"}', /clé est refusée/],
    [401, '', /clé est refusée/],
    [
      404,
      '{"code":"PGRST205","message":"Could not find the table \'public.users\'","details":null,"hint":null}',
      /table manque.*public\.users/,
    ],
    [400, '', /HTTP 400/],
  ])('explains a %i answer', async (status, body, expected) => {
    answer = { status, body };
    const health = await db.checkHealth();
    expect(health.status).toBe('error');
    expect(health.error).toMatch(expected);
  });
});
