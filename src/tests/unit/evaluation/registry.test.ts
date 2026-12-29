import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import EventBus, { BotEvents } from '../../../core/events.js';
import { runAsAgent, runInNewTrace } from '../../../services/evaluation/agentContext.js';
import { AuditTrail } from '../../../services/evaluation/audit/AuditTrail.js';
import type { EvaluationEventRecord } from '../../../services/evaluation/audit/EvaluationRepository.js';
import { EventRegistry } from '../../../services/evaluation/registry/EventRegistry.js';
import { safeReadFileSync } from '../../../utils/safeFs.js';

describe('EventRegistry', () => {
  let bus: EventBus;
  let registry: EventRegistry;
  let logError: jest.SpiedFunction<typeof console.error>;
  const events: EvaluationEventRecord[] = [];
  const record = jest.fn<(event: EvaluationEventRecord) => void>();
  const kinds = () => events.map(({ kind, name }) => `${kind} ${name}`);

  const publish = (name: string, result: unknown = { success: true }): void => {
    bus.publish(BotEvents.PLUGIN_EXECUTED, { name, args: { token: 'argument-prive' }, result });
  };
  const asAgent = (allowedTools: readonly string[] | undefined, action: () => void) =>
    runInNewTrace('hive_main', 'chat', () =>
      runAsAgent('sub_agent_x', async () => action(), allowedTools),
    );

  beforeEach(() => {
    events.length = 0;
    record.mockReset().mockImplementation((event) => void events.push(event));
    logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    bus = new EventBus();
    const mask = (text: string) => text.replaceAll('0612345678', '[[HM_PHONE_1]]');
    registry = new EventRegistry({ bus, record, mask });
    registry.start();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('attribue un succès à l’agent en cours, sans ses arguments', async () => {
    await asAgent(['read_file'], () => publish('read_file'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      agent_id: 'sub_agent_x',
      kind: 'tool_success',
      name: 'read_file',
      detail: null,
    });
    expect(JSON.stringify(events)).not.toContain('argument-prive');
  });

  it('compte `success: false` comme un échec, avec son message masqué', () => {
    publish('send_message', { success: false, message: 'Échec pour 0612345678' });
    expect(events[0]).toMatchObject({
      kind: 'tool_failure',
      detail: 'Échec pour [[HM_PHONE_1]]',
    });
  });

  it('enregistre une exception, masquée avant d’être coupée', () => {
    const error = new Error(`${'a'.repeat(495)}0612345678\u0000`);
    bus.publish(BotEvents.PLUGIN_ERROR, { name: 'read_file', error });
    expect(events[0]?.kind).toBe('tool_failure');
    expect(events[0]?.detail).toBe(`${'a'.repeat(495)}[[HM_`);
  });

  it.each([
    ['absent de la liste', ['read_file'], ['tool_success bash', 'out_of_topology_tool bash']],
    ['dans la liste', ['bash'], ['tool_success bash']],
    ['atteint par `use_tool`', ['use_tool'], ['tool_success bash']],
    ['sans liste connue', undefined, ['tool_success bash']],
  ])('outil %s', async (_case, allowedTools, expected) => {
    await asAgent(allowedTools, () => publish('bash'));
    expect(kinds()).toEqual(expected);
  });

  it('un sous-agent ne garde pas la liste de son parent', async () => {
    await asAgent(['read_file'], () => {
      void runAsAgent('sans_liste', async () => publish('bash'));
    });
    expect(kinds()).toEqual(['tool_success bash']);
  });

  it('un écouteur en erreur ne change pas le résultat de l’outil', () => {
    record.mockImplementation(() => {
      throw new Error('panne');
    });
    expect(() => publish('read_file')).not.toThrow();
    expect(() => bus.publish(BotEvents.PLUGIN_EXECUTED)).not.toThrow();
    expect(logError).toHaveBeenCalledTimes(2);
  });

  it('écoute une seule fois, et plus du tout après l’arrêt', () => {
    registry.start();
    publish('read_file');
    registry.stop();
    publish('read_file');
    expect(events).toHaveLength(1);
  });

  it('écrit les événements par le journal d’audit', async () => {
    const insertEvents = jest
      .fn<(records: readonly EvaluationEventRecord[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    const trail = new AuditTrail();
    await trail.start({
      insertEvents,
      insertCalls: async () => undefined,
      verifyAccess: async () => undefined,
    });
    record.mockImplementation((event) => trail.recordEvent(event));
    publish('read_file');
    await trail.close();
    expect(insertEvents.mock.calls.flatMap(([records]) => records)).toMatchObject([
      { kind: 'tool_success', name: 'read_file' },
    ]);
  });

  it('a exactement les colonnes de la table', () => {
    publish('read_file');
    const script = safeReadFileSync('src/supabase/supabase_setup.sql', 'utf8').toString();
    const [, table = ''] = script.split('CREATE TABLE IF NOT EXISTS public.evaluation_events (');
    const [definition] = table.split('\n);');
    const columns = definition
      .split('\n')
      .map((line) => /^ {2}([a-z_]+) /.exec(line)?.[1])
      .filter((name) => name !== undefined);
    expect(Object.keys(events[0] ?? {})).toEqual(columns);
  });
});
