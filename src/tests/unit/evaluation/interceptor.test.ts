import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ToolCall } from '../../../providers/types.js';
import { runAsAgent } from '../../../services/evaluation/agentContext.js';
import type { AuditedCall } from '../../../services/evaluation/audit/buildCallRecord.js';
import {
  EvaluationInterceptor,
  MaskingFailedError,
  type RoutedResponse,
} from '../../../services/evaluation/EvaluationInterceptor.js';
import { SensitiveVault } from '../../../services/evaluation/armor/SensitiveVault.js';
import type { EvaluationSettings } from '../../../services/evaluation/evaluationSettings.js';

const EMAIL = 'awa.diop@example.com';
const SECRET = `sk-${'a1B2c3D4'.repeat(5)}`;
const MESSAGES = [{ role: 'user', content: `Écris à ${EMAIL} avec ${SECRET}` }];
const MASKED_TEXT = 'Écris à [[HM_EMAIL_1]] avec [[HM_SECRET_1]]';

const toolCall = (args: string): ToolCall => ({
  id: 'appel-1',
  type: 'function',
  function: { name: 'login', arguments: args },
});

describe('EvaluationInterceptor', () => {
  const assertAllowed = jest.fn<() => Promise<void>>();
  const route = jest.fn<(messages: unknown[]) => Promise<RoutedResponse>>();
  const recorded: AuditedCall[] = [];
  let settings: EvaluationSettings;
  let logError: jest.SpiedFunction<typeof console.error>;
  const interceptor = new EvaluationInterceptor({
    settings: () => settings,
    assertAllowed,
    record: (call) => recorded.push(call),
    openVault: (_messages, { allowlist }) =>
      Promise.resolve({
        vault: new SensitiveVault(new Set(allowlist)),
        keep: () => Promise.resolve(),
      }),
  });
  const run = (mode: EvaluationSettings['mode'], messages: unknown[] = MESSAGES) => {
    settings = { ...settings, mode };
    return interceptor.run(messages, { family: 'demandee', model: 'modele-demande' }, route);
  };

  beforeEach(() => {
    recorded.length = 0;
    settings = { mode: 'off', allowlist: [], secret_tools: ['login'] };
    assertAllowed.mockReset().mockResolvedValue(undefined);
    route.mockReset().mockResolvedValue({ content: 'ok' });
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('en `off`, transmet les mêmes objets et n’audite rien', async () => {
    const answer = { content: `[[HM_EMAIL_1]] ${EMAIL}` };
    route.mockResolvedValue(answer);
    expect(await run('off')).toBe(answer);
    expect(route.mock.calls[0]?.[0]).toBe(MESSAGES);
    expect(recorded).toEqual([]);
  });

  it('en `off`, un agent suspendu reste refusé', async () => {
    assertAllowed.mockRejectedValue(new Error('AGENT_BLOCKED'));
    await expect(run('off')).rejects.toThrow('AGENT_BLOCKED');
    expect(route).not.toHaveBeenCalled();
  });

  it('en `observe`, envoie l’original et audite une copie masquée', async () => {
    const answer: RoutedResponse = {
      content: `Envoyé à ${EMAIL}`,
      usage: { prompt_tokens: 12, completion_tokens: 3 },
      usedFamily: 'retenue',
      usedModel: 'modele-retenu',
      costUsd: 0.02,
    };
    route.mockResolvedValue(answer);

    expect(await runAsAgent('hive_main', () => run('observe'))).toBe(answer);
    expect(route.mock.calls[0]?.[0]).toBe(MESSAGES);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      status: 'success',
      context: { agent_id: 'hive_main' },
      family: 'retenue',
      model: 'modele-retenu',
      usage: { prompt_tokens: 12, completion_tokens: 3 },
      costUsd: 0.02,
      redactions: { EMAIL: 1, SECRET: 1 },
      maskedMessages: [{ role: 'user', content: MASKED_TEXT }],
      maskedResponse: { content: 'Envoyé à [[HM_EMAIL_1]]' },
    });
    expect(recorded[0]?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('en `enforce`, le fournisseur ne voit aucune donnée et l’appelant retrouve les siennes', async () => {
    route.mockResolvedValue({
      content: 'Mail à [[HM_EMAIL_1]], clé [[HM_SECRET_1]]',
      thought: 'penser à [[HM_EMAIL_1]]',
      toolCalls: [toolCall('{"to":"[[HM_EMAIL_1]]","key":"[[HM_SECRET_1]]"}')],
    });

    const served = await run('enforce');
    expect(route.mock.calls[0]?.[0]).toEqual([{ role: 'user', content: MASKED_TEXT }]);
    expect(served.content).toBe(`Mail à ${EMAIL}, clé [[HM_SECRET_1]]`);
    expect(served.thought).toBe('penser à [[HM_EMAIL_1]]');
    expect(served.toolCalls).toEqual([toolCall(JSON.stringify({ to: EMAIL, key: SECRET }))]);
    expect(MESSAGES[0]?.content).toContain(EMAIL);

    expect(recorded).toHaveLength(1);
    const audited = JSON.stringify(recorded);
    expect(audited).not.toContain(EMAIL);
    expect(audited).not.toContain(SECRET);
    expect(recorded[0]?.maskedResponse).toMatchObject({
      toolCalls: [toolCall('{"to":"[[HM_EMAIL_1]]","key":"[[HM_SECRET_1]]"}')],
    });
  });

  it.each([
    ['sans texte ni outil', { content: null, toolCalls: null }],
    [
      'avec un outil sans arguments',
      { content: '', toolCalls: [{ ...toolCall(''), function: { name: 'heure', arguments: '' } }] },
    ],
  ])('en `enforce`, rend telle quelle une réponse %s', async (_case, answer) => {
    route.mockResolvedValue(answer);
    expect(await run('enforce')).toEqual(answer);
  });

  it('ne masque pas une valeur de la liste blanche', async () => {
    settings = { mode: 'off', allowlist: [EMAIL] };
    await run('enforce');
    expect(route.mock.calls[0]?.[0]).toEqual([
      { role: 'user', content: `Écris à ${EMAIL} avec [[HM_SECRET_1]]` },
    ]);
  });

  it('audite un échec, message d’erreur masqué, et rend l’erreur d’origine', async () => {
    const failure = new Error(`Clé refusée : ${SECRET}`);
    route.mockRejectedValue(failure);
    await expect(run('observe')).rejects.toBe(failure);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      status: 'failure',
      family: 'demandee',
      model: 'modele-demande',
      maskedResponse: { error: 'Clé refusée : [[HM_SECRET_1]]' },
    });
  });

  it('audite un refus sans rien envoyer ni garder du contenu', async () => {
    assertAllowed.mockRejectedValue(new Error('AGENT_BLOCKED'));
    await expect(run('observe')).rejects.toThrow('AGENT_BLOCKED');
    expect(route).not.toHaveBeenCalled();
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.status).toBe('blocked');
    expect(recorded[0]?.maskedMessages).toBeUndefined();
  });

  describe('masquage impossible', () => {
    const unmaskable = [{ role: 'user', content: new Map([['email', EMAIL]]) }];

    it.each([
      ['un objet non sérialisable', unmaskable],
      ['un message en texte brut', [`écris à ${EMAIL}`]],
    ])('en `enforce`, refuse l’appel pour %s', async (_case, messages) => {
      await expect(run('enforce', messages)).rejects.toThrow(MaskingFailedError);
      expect(route).not.toHaveBeenCalled();
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ status: 'failure', qualityIssues: ['masking_failed'] });
    });

    it('en `observe`, sert l’appel et ne garde que les métadonnées', async () => {
      route.mockResolvedValue({ content: EMAIL, usedModel: 'modele-retenu' });
      expect((await run('observe', unmaskable)).content).toBe(EMAIL);
      expect(route.mock.calls[0]?.[0]).toBe(unmaskable);
      expect(recorded[0]).toMatchObject({
        status: 'success',
        model: 'modele-retenu',
        qualityIssues: ['masking_failed'],
      });
      expect(JSON.stringify(recorded)).not.toContain(EMAIL);
    });

    it('en `observe`, rend l’erreur du fournisseur', async () => {
      route.mockRejectedValue(new Error('panne'));
      await expect(run('observe', unmaskable)).rejects.toThrow('panne');
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject({ status: 'failure', qualityIssues: ['masking_failed'] });
    });

    it('sert une réponse de forme inattendue sans la conserver', async () => {
      const thought = new Date(0) as unknown as string;
      route.mockResolvedValue({ content: 'ok', thought });
      expect((await run('observe')).content).toBe('ok');
      expect(recorded[0]?.status).toBe('success');
      expect(recorded[0]?.maskedResponse).toBeUndefined();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining('Réponse non auditée'));
    });
  });
});
