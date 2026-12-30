import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const { redis, switchToMock } = await import('../../../services/redisClient.js');
switchToMock(redis);

const { workingMemory } = await import('../../../services/workingMemory.js');
const { botCore } = await import('../../../core/index.js');
const { container } = await import('../../../core/ServiceContainer.js');
const { tieredContextLoader } = await import('../../../core/context/TieredContextLoader.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { providerRouter } = await import('../../../providers/index.js');
const { planner } = await import('../../../services/agentic/Planner.js');

type AsyncStep = (...args: unknown[]) => Promise<unknown>;
type Steps = Record<
  | '_handleMessage'
  | '_checkAutonomousEventTriggers'
  | '_handleTextCommandOrInterception'
  | '_shouldProcessMessage'
  | '_downloadMediaImages'
  | '_downloadMediaDocumentNotice'
  | '_validateAndExecuteSingleTool'
  | '_optimizeReActHistory'
  | '_naturalDelay',
  AsyncStep
>;
interface SentMessage {
  role: string;
  content: unknown;
}
type ModelAnswer = Awaited<ReturnType<typeof providerRouter.chat>>;

const steps = botCore as unknown as Steps;
const IMAGE = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } };
const NOTICE = '\n[Fichier reçu : rapport.pdf]';
const requests: SentMessage[][] = [];
// La compression est remplacée, sauf dans le test qui la vise : le prompt système dépasse à lui
// seul son seuil et ferait disparaître l'historique amorcé.
let compaction: jest.SpiedFunction<AsyncStep>;
let chatCount = 0;
let chatId = '';

/** Conversation de la demande `index` au modèle, sans le prompt système. */
function conversation(index = 0): SentMessage[] {
  return (requests.at(index) ?? []).filter((message) => message.role !== 'system');
}

function useGroup(): void {
  chatId = `current-message-${chatCount}@g.us`;
}

async function receive(text: string): Promise<void> {
  const isGroup = chatId.endsWith('@g.us');
  await steps._handleMessage({
    data: { chatId, sender: 'alice-jid', senderName: 'Alice', text, isGroup },
  });
}

async function seedExchange(speakerHash?: string): Promise<void> {
  await workingMemory.addMessage(chatId, 'user', 'bonjour', speakerHash, 'Bob');
  await workingMemory.addMessage(chatId, 'assistant', 'Salut !');
}

/** `answer` répond aux demandes de la boucle ReAct, les seules à déclarer des outils. */
function useModel(answer: () => Record<string, unknown>): void {
  jest.spyOn(providerRouter, 'chat').mockImplementation(async (messages, options) => {
    if (!options || !('tools' in options)) return { content: 'Résumé.' } as ModelAnswer;
    requests.push(structuredClone(messages) as unknown as SentMessage[]);
    return answer() as unknown as ModelAnswer;
  });
}

beforeEach(() => {
  chatCount += 1;
  chatId = `current-message-${chatCount}@s.whatsapp.net`;
  requests.length = 0;

  const services: Record<string, unknown> = {
    groupService: { trackActivity: async () => undefined },
    memory: { store: async () => undefined },
  };
  jest.spyOn(container, 'get').mockImplementation((name: string) => Reflect.get(services, name));
  jest.spyOn(botCore, 'workingMemory', 'get').mockReturnValue(workingMemory);
  jest.spyOn(botCore, 'userService', 'get').mockReturnValue({
    recordInteraction: async () => undefined,
    getSpeakerHash: async () => 'A1',
  } as unknown as typeof botCore.userService);
  jest.spyOn(botCore, 'runtime', 'get').mockReturnValue({} as typeof botCore.runtime);
  jest.spyOn(botCore.transport, 'setPresence').mockResolvedValue(undefined);
  jest.spyOn(botCore.transport, 'sendUniversalResponse').mockResolvedValue(undefined);

  jest.spyOn(steps, '_checkAutonomousEventTriggers').mockResolvedValue(undefined);
  jest.spyOn(steps, '_handleTextCommandOrInterception').mockResolvedValue(false);
  jest.spyOn(steps, '_shouldProcessMessage').mockResolvedValue({ process: true });
  jest.spyOn(steps, '_downloadMediaImages').mockResolvedValue([]);
  jest.spyOn(steps, '_downloadMediaDocumentNotice').mockResolvedValue('');
  jest.spyOn(steps, '_naturalDelay').mockResolvedValue(undefined);
  compaction = jest.spyOn(steps, '_optimizeReActHistory').mockResolvedValue(undefined);
  jest.spyOn(pluginLoader, 'getRelevantTools').mockResolvedValue([]);
  jest.spyOn(pluginLoader, 'findTextHandler').mockReturnValue(null);
  jest.spyOn(planner, 'needsPlanning').mockResolvedValue(false);
  // Sans bloc <thought>, le validateur de format rejette la réponse et relance le modèle.
  useModel(() => ({ content: '<thought>ok</thought>Bien reçu.' }));
  tieredContextLoader.workingMemory =
    workingMemory as unknown as typeof tieredContextLoader.workingMemory;
});

afterEach(() => {
  jest.restoreAllMocks();
  tieredContextLoader.workingMemory = null;
});

describe('Message en cours dans la demande au modèle', () => {
  it('part une seule fois, à la suite de l’historique', async () => {
    await seedExchange();
    await receive('quelle heure est-il ?');

    expect(conversation()).toEqual([
      { role: 'user', content: 'bonjour' },
      { role: 'assistant', content: 'Salut !' },
      { role: 'user', content: 'quelle heure est-il ?' },
    ]);

    await receive('merci');
    expect(requests).toHaveLength(2);
    expect(conversation(1).slice(2)).toEqual([
      { role: 'user', content: 'quelle heure est-il ?' },
      { role: 'assistant', content: 'Bien reçu.' },
      { role: 'user', content: 'merci' },
    ]);
  });

  it('garde le nom de qui parle en groupe', async () => {
    useGroup();
    await seedExchange('B2');
    await receive('à quelle heure ?');

    expect(conversation()).toEqual([
      { role: 'user', content: '[Bob] [B2]: bonjour' },
      { role: 'assistant', content: 'Salut !' },
      { role: 'user', content: '[Alice] [A1]: à quelle heure ?' },
    ]);
  });

  it.each([
    ['en privé', false, 'regarde', 'regarde'],
    ['en groupe', true, 'regarde', '[Alice] [A1]: regarde'],
    ['en groupe et sans légende', true, '', '[Alice] [A1]: Que vois-tu sur cette image ?'],
  ])('part une seule fois avec son image %s', async (_case, isGroup, caption, sentText) => {
    if (isGroup) useGroup();
    await seedExchange();
    jest.spyOn(steps, '_downloadMediaImages').mockResolvedValue([IMAGE]);
    await receive(caption);

    expect(conversation().slice(2)).toEqual([
      { role: 'user', content: [{ type: 'text', text: sentText }, IMAGE] },
    ]);
  });

  it.each([
    ['en privé', false, 'lis ça', `lis ça${NOTICE}`],
    ['en groupe', true, 'lis ça', `[Alice] [A1]: lis ça${NOTICE}`],
    ['en groupe et sans légende', true, '', `[Alice] [A1]: ${NOTICE}`],
  ])('part une seule fois avec son document %s', async (_case, isGroup, caption, sentText) => {
    if (isGroup) useGroup();
    await seedExchange();
    jest.spyOn(steps, '_downloadMediaDocumentNotice').mockResolvedValue(NOTICE);
    await receive(caption);

    expect(conversation().slice(2)).toEqual([{ role: 'user', content: sentText }]);
  });

  it('reste mot pour mot quand l’historique est compressé, jusqu’au bilan final', async () => {
    useGroup();
    await seedExchange('B2');
    compaction.mockRestore();
    jest.spyOn(steps, '_downloadMediaImages').mockResolvedValue([IMAGE]);
    jest.spyOn(steps, '_validateAndExecuteSingleTool').mockImplementation(async (call) => {
      const { id } = call as { id: string };
      return { role: 'tool', tool_call_id: id, name: 'noter', content: 'fait' };
    });
    useModel(() => ({
      content: '',
      toolCalls: [{ id: `appel-${requests.length}`, function: { name: 'noter' } }],
    }));
    await receive('regarde');

    // Dix étapes, puis la demande du bilan.
    expect(requests).toHaveLength(11);
    const current = {
      role: 'user',
      content: [{ type: 'text', text: '[Alice] [A1]: regarde' }, IMAGE],
    };
    for (const index of requests.keys()) {
      const sent = conversation(index).filter(({ content }) =>
        JSON.stringify(content).includes('regarde'),
      );
      expect(sent).toEqual([current]);
    }
  });

  it.each([
    [
      'refuse le message',
      () => jest.spyOn(redis, 'rPush').mockRejectedValue(new Error('écriture refusée')),
    ],
    [
      'est fermé',
      () => {
        jest.spyOn(redis, 'connect').mockResolvedValue(redis);
        jest.spyOn(redis, 'isOpen', 'get').mockReturnValue(false);
      },
    ],
  ])('garde le nom de qui parle quand Redis %s', async (_case, breakRedis) => {
    useGroup();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    breakRedis();
    await receive('à quelle heure ?');

    expect(conversation()).toEqual([{ role: 'user', content: '[Alice] [A1]: à quelle heure ?' }]);
  });

  it('part quand même quand la mémoire de travail ne rend aucun historique', async () => {
    jest.spyOn(workingMemory, 'getContext').mockResolvedValue(undefined as never);
    await receive('bonjour');

    expect(conversation()).toEqual([{ role: 'user', content: 'bonjour' }]);
  });

  it('n’écarte ni un message identique plus ancien, ni un message arrivé entre-temps', async () => {
    await workingMemory.addMessage(chatId, 'user', 'ok');
    await workingMemory.addMessage(chatId, 'assistant', 'Bien.');
    jest.spyOn(steps, '_downloadMediaDocumentNotice').mockImplementation(async () => {
      await workingMemory.addMessage(chatId, 'user', 'et aussi ceci');
      return '';
    });
    await receive('ok');

    expect(conversation()).toEqual([
      { role: 'user', content: 'ok' },
      { role: 'assistant', content: 'Bien.' },
      { role: 'user', content: 'et aussi ceci' },
      { role: 'user', content: 'ok' },
    ]);
  });
});
