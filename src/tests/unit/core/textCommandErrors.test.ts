import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { format } from 'node:util';

process.env.SUPABASE_URL = 'http://localhost:54321';
process.env.SUPABASE_KEY = 'dummy';
process.env.NODE_ENV = 'test';

const { botCore } = await import('../../../core/index.js');
const { container } = await import('../../../core/ServiceContainer.js');
const { pluginLoader } = await import('../../../plugins/loader.js');
const { adminService } = await import('../../../services/adminService.js');
const { workingMemory } = await import('../../../services/workingMemory.js');
const { SchedulerHandler } = await import('../../../core/handlers/schedulerHandler.js');
const { filterDB } = await import('../../../plugins/whatsapp/group_manager/database.js');
const { filterProcessor } = await import('../../../plugins/whatsapp/group_manager/processor.js');
const { providerRouter } = await import('../../../providers/index.js');
const { tieredContextLoader } = await import('../../../core/context/TieredContextLoader.js');
const { textCommandReply } = await import('../../../core/commandReply.js');

// Même ordre que `pluginLoader.loadAll()` : il décide quel module prend `.shutdown`.
const MODULES = await Promise.all([
  import('../../../plugins/base/admin/index.js'),
  import('../../../plugins/base/dev_tools/index.js'),
  import('../../../plugins/base/system/index.js'),
  import('../../../plugins/media/tts/index.js'),
  import('../../../plugins/web/wikipedia/index.js'),
  import('../../../plugins/whatsapp/group_manager/index.js'),
  import('../../../plugins/whatsapp/sticker/index.js'),
]);

const GENERIC = "Oups, j'ai bugué 😅 Réessaie !";
const CAUSE = 'GEMINI_API_KEY missing at Provider.call (gemini.ts:42)';
const IMAGE = { raw: { message: { imageMessage: {} } } };

type Message = Record<string, unknown>;
type Bot = Record<string, (...args: unknown[]) => Promise<unknown>>;
const bot = botCore as unknown as Bot;

const fail = () => Promise.reject(new Error(CAUSE));
let sent: unknown[] = [];
let logged: string[] = [];

const messageFor = (text: string, isGroup: boolean, extra: Message = {}): Message => ({
  chatId: 'chat',
  sender: 'user',
  text,
  isGroup,
  ...extra,
});

async function command(text: string, isGroup = false, extra: Message = {}): Promise<unknown> {
  const message = messageFor(text, isGroup, extra);
  return bot._handleTextCommandOrInterception(message, text, 'chat', 'user', isGroup);
}

function as(role: 'admin' | 'stranger') {
  jest.spyOn(adminService, 'isGlobalAdmin').mockResolvedValue(role === 'admin');
  jest.spyOn(adminService, 'isSuperUser').mockResolvedValue(role === 'admin');
  jest.spyOn(botCore.transport, 'isAdmin').mockResolvedValue(role === 'admin');
}

function breakVoiceProvider() {
  jest
    .spyOn(container, 'get')
    .mockImplementation(((name: string) =>
      name === 'voiceProvider' ? { textToSpeechGeminiFirst: fail } : undefined) as never);
}

beforeAll(() => {
  for (const { default: plugin } of MODULES) {
    const loaded = plugin as unknown as Parameters<typeof pluginLoader._registerPluginHandlers>[0];
    pluginLoader.plugins.set(loaded.name, loaded);
    pluginLoader._registerPluginHandlers(loaded);
  }
});

beforeEach(() => {
  sent = [];
  logged = [];
  for (const method of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      if (method === 'error') logged.push(format(...args));
    });
  }
  jest.spyOn(botCore.transport, 'sendText').mockImplementation(async (_chat, text) => {
    sent.push(text);
  });
  jest.spyOn(botCore.transport, 'setPresence').mockResolvedValue(undefined);
  // `.shutdown` et `.stop` ne doivent jamais arrêter Jest.
  jest.spyOn(process, 'kill').mockReturnValue(true);
});

afterEach(() => {
  jest.restoreAllMocks();
  Reflect.deleteProperty(botCore.transport, 'sendContact');
});

describe('a module failing on a text command', () => {
  it.each([
    ['tts: voice provider error', () => command('.tts salut'), () => breakVoiceProvider(), CAUSE],
    [
      'admin: storage error',
      () => command('.pv.audio.off'),
      () => {
        as('admin');
        jest.spyOn(workingMemory, 'setPvAudioDisabled').mockImplementation(fail);
      },
      CAUSE,
    ],
    [
      'system: module throws, the loader builds TOOL_ERROR',
      () => command('.stop'),
      () => jest.spyOn(adminService, 'isSuperUser').mockImplementation(fail),
      CAUSE,
    ],
    [
      'dev_tools: the contact cannot be sent',
      () => command('.devcontact'),
      () => Object.assign(botCore.transport, { sendContact: fail }),
      CAUSE,
    ],
    [
      'wikipedia: network error',
      () => command('[wiki:Chat]'),
      () => jest.spyOn(globalThis, 'fetch').mockImplementation(fail),
      CAUSE,
    ],
    [
      'sticker: download error',
      () => command('[sticker]', false, IMAGE),
      () => jest.spyOn(botCore.transport, 'downloadMedia').mockImplementation(fail),
      CAUSE,
    ],
    [
      'group_manager: database error on .task',
      () => command('.task filter list', true),
      () => {
        as('admin');
        jest.spyOn(filterDB, 'getFilters').mockImplementation(fail);
      },
      CAUSE,
    ],
    [
      'group_manager: .task throws',
      () => command('.task filter list', true),
      () => jest.spyOn(botCore.transport, 'isAdmin').mockImplementation(fail),
      CAUSE,
    ],
  ])('sends only the generic message (%s)', async (_label, run, arrange, cause) => {
    arrange();

    await expect(run()).resolves.toBe(true);

    expect(sent).toEqual([GENERIC]);
    expect(logged.join('\n')).toContain(cause);
  });

  it('keeps the AI answer when the command it wrote fails', async () => {
    const request = jest.spyOn(globalThis, 'fetch').mockImplementation(fail);

    await expect(
      bot._tryTextCommandFallback('Voici [wiki:Chat]', messageFor('', false), 'chat', 'user'),
    ).resolves.toBe('Voici [wiki:Chat]');
    expect(request).toHaveBeenCalled();
  });
});

describe('what a text command still tells the user', () => {
  it.each([
    ['.shutdown refused', '.shutdown', false, 'UNAUTHORIZED: global admin required'],
    ['.stop refused', '.stop', false, 'DENIED: Only the Creator'],
    ['admin command refused', '.pv.audio.off', false, 'DENIED: Command reserved'],
    ['group-only command', '.mute.audio_for_all', false, 'only works in **groups**'],
    ['sticker without image', '[sticker]', false, 'IMAGE_REQUIRED'],
    ['mute without target', '.task mute', true, "Mentionnez l'utilisateur à mute"],
    ['unmute without target', '.task unmute', true, 'No user specified'],
  ])('%s', async (_label, text, isGroup, expected) => {
    as(isGroup || text === '.mute.audio_for_all' ? 'admin' : 'stranger');

    await command(text, isGroup);

    expect(sent).toEqual([expect.stringContaining(expected)]);
  });

  it.each([
    ['no result', 404, 'No results found for "Zzz"'],
    ['missing query', 200, 'Tell me what you want to search for!'],
  ])('wikipedia: %s', async (_label, status, expected) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }));

    await command(status === 404 ? '[wiki:Zzz]' : '[wiki: ]');

    expect(sent).toEqual([expect.stringContaining(expected)]);
  });

  it('wikipedia: missing article', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('page does not exist'));

    await command('[wiki:Zzz]');

    expect(sent).toEqual([expect.stringContaining('does not exist on Wikipedia')]);
  });

  it('tts answers with the voice note alone, without naming the provider', async () => {
    const speak = async () => ({ audioBuffer: Buffer.from('x'), provider: 'gemini' });
    jest.spyOn(container, 'get').mockReturnValue({ textToSpeechGeminiFirst: speak } as never);
    const voiceNote = jest.spyOn(botCore.transport, 'sendVoiceNote').mockResolvedValue(undefined);

    await command('.tts salut');

    expect(voiceNote).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
  });

  it('a successful command is sent unchanged', async () => {
    as('stranger');

    await command('.sys');

    expect(sent).toEqual([expect.stringContaining('SYSTEM STATUS')]);
  });

  it('a refusal without any text stays silent', async () => {
    as('stranger');

    await expect(command('.task filter add spam', true)).resolves.toBe(true);

    expect(sent).toEqual([]);
    expect(logged.join('\n')).toContain('Only admins can use this module');
  });
});

describe('textCommandReply', () => {
  const reply = (result: object) => textCommandReply('cmd', async () => result);

  it('masks a module that forgot to say whether it succeeded', async () => {
    await expect(reply({ message: CAUSE })).resolves.toBe(GENERIC);
    expect(logged.join('\n')).toContain(CAUSE);
  });

  it('says nothing when a failed module had no message, and logs the cause', async () => {
    await expect(reply({ success: false, error: CAUSE })).resolves.toBeNull();
    expect(logged.join('\n')).toContain(CAUSE);
  });

  it('says nothing for a success the module keeps to itself', async () => {
    await expect(reply({ success: true, userFacing: false, message: 'ok' })).resolves.toBeNull();
    expect(logged).toEqual([]);
  });

  it('logs the cause of a thrown error', async () => {
    await expect(textCommandReply('cmd', fail)).resolves.toBe(GENERIC);
    expect(logged.join('\n')).toContain(CAUSE);
  });
});

describe('other technical failures posted to a chat', () => {
  it('a scheduled ban that fails tells the group without the cause', async () => {
    const transport = { banUser: fail, sendText: botCore.transport.sendText };
    const handler = new SchedulerHandler(transport as never) as unknown as Bot;

    await handler._executeBanCommand('chat', 'COMMAND:BAN_USER:22501@s.whatsapp.net|spam');

    expect(sent).toEqual(['⚠️ Échec du ban planifié.']);
    expect(logged.join('\n')).toContain(CAUSE);
  });

  it('the group filter gives a plain reason when its analysis fails', async () => {
    jest.spyOn(providerRouter, 'chat').mockImplementation(fail);

    const decision = await filterProcessor._contextualAnalysis('texte', {
      keyword: 'casino',
      severity: 'warn',
    } as never);

    expect(decision).toEqual({ shouldAct: true, reason: 'mot interdit', severity: 'warn' });
    expect(logged.join('\n')).toContain(CAUSE);
  });

  it('a failing live voice API gets the generic message', async () => {
    jest.spyOn(container, 'has').mockReturnValue(true);
    jest
      .spyOn(container, 'get')
      .mockImplementation(((name: string) =>
        name === 'geminiLiveProvider' ? { processAudioWithTools: fail } : {}) as never);
    jest.spyOn(tieredContextLoader, 'load').mockResolvedValue({ systemPrompt: '' } as never);
    jest.spyOn(bot, '_getLiveAudioTools').mockResolvedValue([]);

    await bot._handleNativeAudioFlow({ audioBuffer: Buffer.from('x') }, 'chat');

    expect(sent).toEqual([GENERIC]);
    expect(logged.join('\n')).toContain(CAUSE);
  });
});

describe('the same failure reaching the model through a tool call', () => {
  beforeEach(() => {
    const prototype = Object.getPrototypeOf(botCore) as Record<string, unknown>;
    jest.spyOn(prototype, 'agentMemory', 'get').mockReturnValue({
      logAction: async () => null,
      hasRecentFailure: async () => ({ hasFailure: false }),
    });
  });

  const callTool = (name: string, args: object) =>
    bot._executeTool(
      { function: { name, arguments: JSON.stringify(args) } },
      messageFor('', false),
    ) as Promise<{ success: boolean; message: string }>;

  it('keeps the cause returned by the module', async () => {
    breakVoiceProvider();

    const result = await callTool('text_to_speech', { text: 'salut' });

    expect(result.message).toBe(`Failed to generate audio: ${CAUSE}`);
  });

  it('keeps the cause of a thrown error', async () => {
    jest.spyOn(adminService, 'isSuperUser').mockImplementation(fail);

    const result = await callTool('os_system_info', {});

    expect(result.message).toContain('TOOL_ERROR');
    expect(result.message).toContain(CAUSE);
  });
});
