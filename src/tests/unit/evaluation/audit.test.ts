import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AuditQueue } from '../../../services/evaluation/audit/AuditQueue.js';
import { AuditTrail } from '../../../services/evaluation/audit/AuditTrail.js';
import {
  buildCallRecord,
  type AuditedCall,
} from '../../../services/evaluation/audit/buildCallRecord.js';
import type { EvaluationCallRecord } from '../../../services/evaluation/audit/EvaluationRepository.js';
import { MessageHistory } from '../../../services/evaluation/audit/MessageHistory.js';
import {
  MAX_CONTENT_LENGTH,
  storableMessages,
  storableObject,
} from '../../../services/evaluation/audit/storableContent.js';
import { safeReadFileSync } from '../../../utils/safeFs.js';

const QUESTION = { role: 'user', content: 'appelle [[HM_PHONE_1]]' };
const ANSWER = { role: 'assistant', content: 'fait' };
const CALL: AuditedCall = {
  context: { agent_id: 'system', trace_id: 'trace-1', chat_ref: null },
  status: 'success',
  startedAt: new Date('2026-12-29T03:00:00.000Z'),
  durationMs: 420.6,
  maskedMessages: [QUESTION],
  maskedResponse: ANSWER,
};

/** Une écriture dont le test décide de la fin. */
function heldWrites<T>() {
  const releases: (() => void)[] = [];
  const batches: T[][] = [];
  const write = (batch: readonly T[]): Promise<void> => {
    batches.push([...batch]);
    return new Promise((resolve) => releases.push(resolve));
  };
  return { write, batches, releases };
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

describe('AuditQueue', () => {
  const onLoss = jest.fn<(reason: string, lost: number) => void>();
  beforeEach(() => {
    onLoss.mockReset();
  });

  it('écrit par lots, dans l’ordre', async () => {
    const batches: number[][] = [];
    const write = async (batch: readonly number[]) => void batches.push([...batch]);
    const queue = new AuditQueue<number>({ capacity: 10, batchSize: 2, write, onLoss });
    for (const value of [1, 2, 3, 4, 5]) queue.enqueue(value);
    await queue.flush();
    expect(batches).toEqual([[1, 2], [3, 4], [5]]);
    expect(queue.pendingRecords).toBe(0);
  });

  it('écrit une ligne ajoutée à n’importe quel instant de la fin d’un vidage', async () => {
    for (let steps = 0; steps < 12; steps += 1) {
      const written: number[] = [];
      const write = async (batch: readonly number[]) => void written.push(...batch);
      const queue = new AuditQueue<number>({ capacity: 10, batchSize: 2, write, onLoss });
      queue.enqueue(1);
      for (let step = 0; step < steps; step += 1) await Promise.resolve();
      queue.enqueue(2);
      await nextTurn();
      expect(written).toEqual([1, 2]);
    }
  });

  it('pleine, perd les nouvelles lignes et les compte une fois', async () => {
    const { write, batches, releases } = heldWrites<number>();
    const queue = new AuditQueue<number>({ capacity: 2, batchSize: 2, write, onLoss });
    expect([1, 2, 3, 4].map((value) => queue.enqueue(value))).toEqual([true, true, false, false]);
    await nextTurn();
    releases[0]();
    await queue.flush();
    expect(batches).toEqual([[1, 2]]);
    expect(queue.lostRecords).toBe(2);
    expect(onLoss.mock.calls).toEqual([["file d'audit pleine", 2]]);
  });

  it('compte un lot refusé et continue avec le suivant', async () => {
    const write = jest
      .fn<(batch: readonly number[]) => Promise<void>>()
      .mockRejectedValueOnce(new Error('base injoignable'))
      .mockResolvedValue(undefined);
    const queue = new AuditQueue<number>({ capacity: 10, batchSize: 1, write, onLoss });
    queue.enqueue(1);
    queue.enqueue(2);
    await queue.flush();
    expect(write).toHaveBeenLastCalledWith([2]);
    expect(queue.lostRecords).toBe(1);
    expect(onLoss.mock.calls).toEqual([['base injoignable', 1]]);
  });
});

describe('contenu conservé', () => {
  it('garde les messages récents et signale la coupure', () => {
    const old = { role: 'system', content: 'a'.repeat(MAX_CONTENT_LENGTH) };
    const { content, isTruncated } = storableMessages([QUESTION, old, ANSWER]);
    expect(isTruncated).toBe(true);
    expect(content.at(-1)).toEqual(ANSWER);
    expect(content).toHaveLength(2);
    expect(JSON.stringify(content).length).toBeLessThan(MAX_CONTENT_LENGTH + 200);
  });

  it('retire ce que la base refuserait : caractère nul et emoji coupé', () => {
    const text = `${'a'.repeat(MAX_CONTENT_LENGTH - 6)}\u0000😀😀😀`;
    const { content } = storableMessages([{ content: text }]);
    const kept = String(content[0]?.content);
    expect(kept).not.toMatch(/\p{Surrogate}/u);
    expect(kept).not.toContain('\u0000');
    expect(kept.endsWith('😀😀\uFFFD')).toBe(true);
  });

  it('ne garde ni image ni son, et laisse le message d’origine intact', () => {
    const part = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } };
    const { content } = storableMessages([{ role: 'user', content: [part] }]);
    expect(content).toEqual([
      { role: 'user', content: [{ type: 'image_url', image_url: '[non conservé]' }] },
    ]);
    expect(part.image_url.url).toContain('AAAA');
  });
});

describe('storableObject', () => {
  it('garde les nombres et les booléens tels quels, et les compte dans la limite', () => {
    const value = { index: 12, done: true, text: 'a'.repeat(MAX_CONTENT_LENGTH) };
    const { content, isTruncated } = storableObject(value);
    expect(content).toMatchObject({ index: 12, done: true });
    expect(String(content.text)).toHaveLength(MAX_CONTENT_LENGTH - '12true'.length);
    expect(isTruncated).toBe(true);
  });
});

describe('MessageHistory', () => {
  it('ne renvoie que les messages ajoutés, avec l’empreinte des précédents', () => {
    const history = new MessageHistory();
    const first = history.takeNew('t', [QUESTION]);
    const second = history.takeNew('t', [QUESTION, ANSWER]);
    const third = history.takeNew('t', [QUESTION, ANSWER, QUESTION]);
    expect(first).toEqual({ prefixHash: null, messages: [QUESTION] });
    expect(second.messages).toEqual([ANSWER]);
    expect(third.messages).toEqual([QUESTION]);
    expect(second.prefixHash).toMatch(/^[0-9a-f]{64}$/);
    expect(third.prefixHash).not.toBe(second.prefixHash);
  });

  it.each([
    ['modifié', [ANSWER, ANSWER]],
    ['raccourci', []],
  ])('renvoie tout pour un historique %s', (_case, messages) => {
    const history = new MessageHistory();
    history.takeNew('t', [QUESTION]);
    expect(history.takeNew('t', messages)).toEqual({ prefixHash: null, messages });
  });

  it('oublie la conversation la plus ancienne au-delà de 200', () => {
    const history = new MessageHistory();
    for (let index = 0; index <= 200; index += 1) history.takeNew(`t${index}`, [QUESTION]);
    expect(history.takeNew('t0', [QUESTION, ANSWER]).prefixHash).toBeNull();
    expect(history.takeNew('t200', [QUESTION, ANSWER]).prefixHash).not.toBeNull();
  });
});

describe('buildCallRecord', () => {
  it('produit une ligne que la base accepte', () => {
    const usage = { prompt_tokens: 12.4, completion_tokens: Number.NaN };
    const record = buildCallRecord({ ...CALL, usage }, { prefixHash: null, messages: [QUESTION] });
    expect(record).toMatchObject({
      created_at: '2026-12-29T03:00:00.000Z',
      latency_ms: 421,
      tokens_in: 12,
      tokens_out: null,
      request_delta: [QUESTION],
      response: ANSWER,
      is_truncated: false,
    });
  });

  it('ne garde aucun contenu quand le masquage a échoué', () => {
    const unmasked = { ...CALL, maskedMessages: undefined, maskedResponse: undefined };
    expect(buildCallRecord(unmasked, null)).toMatchObject({ request_delta: null, response: null });
  });
});

describe('AuditTrail', () => {
  let logError: jest.SpiedFunction<typeof console.error>;
  const insertCalls = jest.fn<(records: readonly EvaluationCallRecord[]) => Promise<void>>();
  const verifyAccess = jest.fn<() => Promise<void>>();
  const repository = { insertCalls, verifyAccess, insertEvents: async () => undefined };
  const written = () => insertCalls.mock.calls.flatMap(([records]) => records);

  beforeEach(() => {
    insertCalls.mockReset().mockResolvedValue(undefined);
    verifyAccess.mockReset().mockResolvedValue(undefined);
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('écrit les lignes en attente à la fermeture', async () => {
    const trail = new AuditTrail();
    await trail.start(repository);
    trail.record(CALL);
    trail.record({ ...CALL, maskedMessages: [QUESTION, ANSWER] });
    trail.record({ ...CALL, maskedMessages: undefined });
    await trail.close();
    const deltas = written().map(({ request_delta }) => request_delta);
    expect(deltas).toEqual([[QUESTION], [ANSWER], null]);
    expect(logError).not.toHaveBeenCalled();
  });

  it('reste inactif sans accès à la base, et le signale', async () => {
    verifyAccess.mockRejectedValue(new Error('clé refusée'));
    const trail = new AuditTrail();
    expect(await trail.start(repository)).toBe(false);
    trail.record(CALL);
    await trail.close();
    expect(insertCalls).not.toHaveBeenCalled();
    expect(logError).toHaveBeenCalledWith('[Audit] Désactivé : clé refusée');
  });

  it('réenregistre l’historique complet après une perte', async () => {
    insertCalls.mockRejectedValueOnce(new Error('panne'));
    const trail = new AuditTrail();
    await trail.start(repository);
    trail.record(CALL);
    await nextTurn();
    trail.record({ ...CALL, maskedMessages: [QUESTION, ANSWER] });
    await trail.close();
    expect(trail.lostRecords).toBe(1);
    expect(written().at(-1)).toMatchObject({
      prefix_hash: null,
      request_delta: [QUESTION, ANSWER],
    });
  });

  it('réenregistre l’historique complet d’un appel refusé par la file pleine', async () => {
    const trail = new AuditTrail();
    await trail.start(repository);
    const refused = { ...CALL, context: { ...CALL.context, trace_id: 'trace-2' } };
    for (let index = 0; index < 500; index += 1) trail.record(CALL);
    trail.record(refused);
    expect(trail.lostRecords).toBe(1);
    await trail.close();
    trail.record({ ...refused, maskedMessages: [QUESTION, ANSWER] });
    await trail.close();
    expect(written()).toHaveLength(501);
    expect(written().at(-1)).toMatchObject({
      prefix_hash: null,
      request_delta: [QUESTION, ANSWER],
    });
  });

  it('démarré deux fois, ne vérifie l’accès qu’une fois', async () => {
    const trail = new AuditTrail();
    expect(trail.lostRecords).toBe(0);
    expect(await trail.start(repository)).toBe(true);
    expect(await trail.start(repository)).toBe(true);
    expect(verifyAccess).toHaveBeenCalledTimes(1);
  });

  it('ne lève rien pour un message impossible à enregistrer', async () => {
    const trail = new AuditTrail();
    await trail.start(repository);
    trail.record({ ...CALL, maskedMessages: [{ content: 10n }] });
    expect(trail.lostRecords).toBe(1);
  });

  it('ne retient pas l’arrêt au-delà du délai', async () => {
    insertCalls.mockReturnValue(new Promise(() => undefined));
    const trail = new AuditTrail();
    await trail.start(repository);
    trail.record(CALL);
    await trail.close(20);
    expect(logError).toHaveBeenCalledWith('[Audit] Arrêt avec 1 ligne(s) non écrite(s).');
  });

  it('est fermé après la déconnexion, pour garder les derniers appels', () => {
    const script = safeReadFileSync('src/bin/hive-mind.ts', 'utf8').toString();
    const disconnected = script.indexOf('botCore.transport.disconnect()');
    const closed = script.indexOf('auditTrail.close()');
    expect(disconnected).toBeGreaterThan(0);
    expect(closed).toBeGreaterThan(disconnected);
    expect(closed).toBeLessThan(script.indexOf('Nettoyage terminé'));
  });
});
