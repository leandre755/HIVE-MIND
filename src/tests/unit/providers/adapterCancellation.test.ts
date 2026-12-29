import { afterAll, afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import OpenAI from 'openai';
import { HuggingFaceAdapter } from '../../../providers/adapters/huggingface.js';
import { adapterRegistry } from '../../../providers/adapters/registry.js';

const MESSAGES = [{ role: 'user', content: 'test' }];
const ANSWER = { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] };

/** Serveur réel : c'est la coupure de la connexion qui prouve l'annulation. */
describe('annulation par l’appelant', () => {
  let isAnswering = true;
  let baseUrl = '';

  const server = createServer((request, response) => {
    request.resume();
    if (!isAnswering) return;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(ANSWER));
  });

  const callModal = (signal?: AbortSignal) =>
    adapterRegistry.modal.chat(MESSAGES, { model: baseUrl, apiKey: 'cle', signal });
  const callHuggingFace = (signal?: AbortSignal) => {
    const adapter = new HuggingFaceAdapter();
    adapter.client = new OpenAI({ baseURL: `${baseUrl}/v1`, apiKey: 'cle', maxRetries: 0 });
    return adapter.chat(MESSAGES, { model: 'modele', signal });
  };
  const callers = [
    ['modal', callModal],
    ['huggingface', callHuggingFace],
  ] as const;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    server.closeAllConnections();
    server.close();
  });

  it.each(callers)('%s répond normalement, avec ou sans signal', async (_name, call) => {
    isAnswering = true;
    expect((await call()).content).toBe('ok');
    expect((await call(new AbortController().signal)).content).toBe('ok');
  });

  it.each(callers)('%s coupe sa requête et n’annonce pas un délai dépassé', async (_name, call) => {
    isAnswering = false;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const caller = new AbortController();
    const received = once(server, 'request') as Promise<[unknown, ServerResponse]>;
    const outcome = call(caller.signal).then(
      () => 'réponse',
      (error: unknown) => String(error),
    );
    const [, response] = await received;
    const closed = once(response, 'close');
    caller.abort();
    expect(await outcome).toMatch(/abort/i);
    expect(await outcome).not.toContain('Timeout');
    await closed;
  });
});

describe('délai propre à l’adaptateur', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each([
    ['cloudflare', 90, adapterRegistry.cloudflare],
    ['cohere', 60, adapterRegistry.cohere],
    ['modal', 120, adapterRegistry.modal],
  ])('%s l’annonce après %i s', async (_name, seconds, adapter) => {
    jest.useFakeTimers();
    jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const outcome = expect(
      adapter.chat(MESSAGES, { model: 'modele', apiKey: 'compte:jeton' }),
    ).rejects.toThrow(`Timeout (${seconds}s)`);
    await jest.advanceTimersByTimeAsync(seconds * 1000);
    await outcome;
  });
});
