import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import EventEmitter from 'node:events';

const mockIsRealMessage = jest.fn<(...args: unknown[]) => boolean>(() => true);
const mockHSet = jest.fn<(...args: unknown[]) => Promise<number>>().mockResolvedValue(1);
const mockExpire = jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true);
const mockDel = jest.fn<(...args: unknown[]) => Promise<number>>().mockResolvedValue(1);
const mockRecordMemberEvent = jest
  .fn<(...args: unknown[]) => Promise<void>>()
  .mockResolvedValue(undefined);

jest.unstable_mockModule('@whiskeysockets/baileys', () => ({
  makeWASocket: jest.fn<(...args: unknown[]) => unknown>(),
  useMultiFileAuthState: jest.fn<(...args: unknown[]) => unknown>(),
  fetchLatestBaileysVersion: jest.fn<(...args: unknown[]) => unknown>(),
  DisconnectReason: {
    connectionClosed: 428,
    connectionLost: 408,
    loggedOut: 401,
    restartRequired: 515,
  },
  delay: jest.fn<(...args: unknown[]) => unknown>(),
  downloadMediaMessage: jest.fn<(...args: unknown[]) => unknown>(),
  isRealMessage: mockIsRealMessage,
  proto: { WebMessageInfo: {} },
}));

const mockRedis = {
  hSet: mockHSet,
  expire: mockExpire,
  del: mockDel,
  hGet: jest.fn<(...args: unknown[]) => Promise<string | null>>().mockResolvedValue(null),
};

jest.unstable_mockModule('../../../services/redisClient.js', () => ({
  redis: mockRedis,
  default: mockRedis,
  ensureConnected: jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
  checkHealth: jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(true),
  disconnect: jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
  switchToMock: jest.fn(),
  InMemoryRedisMock: class {},
}));

const mockUpsert = jest
  .fn<(...args: unknown[]) => Promise<{ error: null }>>()
  .mockResolvedValue({ error: null });
const mockDelete = jest.fn(() => ({
  eq: jest
    .fn<(...args: unknown[]) => Promise<{ error: null }>>()
    .mockResolvedValue({ error: null }),
}));

const mockDb = {
  recordMemberEvent: mockRecordMemberEvent,
  hasLeftBefore: jest.fn<(...args: unknown[]) => Promise<boolean>>().mockResolvedValue(false),
  getGroupFounder: jest
    .fn<(...args: unknown[]) => Promise<string | null>>()
    .mockResolvedValue(null),
  setGroupFounder: jest.fn<(...args: unknown[]) => Promise<void>>().mockResolvedValue(undefined),
};

jest.unstable_mockModule('../../../services/supabase.js', () => ({
  supabase: {
    from: jest.fn(() => ({
      upsert: mockUpsert,
      delete: mockDelete,
    })),
  },
  db: mockDb,
  default: mockDb,
  isSupabaseUrlValid: jest.fn(() => true),
  isSupabaseKeyValid: jest.fn(() => true),
  initSupabaseClient: jest.fn(() => null),
  determineIfGroup: jest.fn(() => false),
}));

const { default: baileysTransport } = await import('../../../core/transport/baileys.js');
const { groupService } = await import('../../../services/groupService.js');
const { GroupHandler } = await import('../../../core/handlers/groupHandler.js');

interface BaileysTestAccess {
  sock: {
    ev: EventEmitter;
    end: jest.Mock<(_err?: Error) => Promise<void>>;
    user?: { id?: string };
  } | null;
  _shouldSkipMessage: (msg: unknown) => boolean;
  _setupGroupParticipantsListener: () => void;
  onGroupEvent: (
    cb: (event: { groupId: string; participants: string[]; action: string }) => void,
  ) => void;
  isAdmin: (groupId: string, userId: string) => Promise<boolean>;
  getGroupMetadata: (groupId: string) => Promise<unknown>;
  _cleanupPreviousSocket: () => Promise<void>;
  _removeRegisteredListeners: () => void;
}

describe('Baileys v7 compatibility contracts', () => {
  const transport = baileysTransport as unknown as BaileysTestAccess;

  beforeEach(() => {
    jest.clearAllMocks();
    transport.sock = null;
  });

  it('calls isRealMessage with a single argument in _shouldSkipMessage', () => {
    mockIsRealMessage.mockReturnValue(true);
    const msg = {
      key: { remoteJid: '123@s.whatsapp.net', fromMe: false },
      message: { conversation: 'hi' },
    };
    expect(transport._shouldSkipMessage(msg)).toBe(false);
    expect(mockIsRealMessage).toHaveBeenCalledTimes(1);
    expect(mockIsRealMessage).toHaveBeenCalledWith(msg);
  });

  it('maps GroupParticipant objects and strings in group-participants.update', async () => {
    const ev = new EventEmitter();
    transport.sock = {
      ev,
      end: jest.fn<(_err?: Error) => Promise<void>>().mockResolvedValue(undefined),
    };
    const received: Array<{ groupId: string; participants: string[]; action: string }> = [];
    transport.onGroupEvent((event) => {
      received.push(event);
    });
    transport._setupGroupParticipantsListener();

    ev.emit('group-participants.update', {
      id: 'group1@g.us',
      action: 'modify',
      participants: [
        { id: '111@lid', phoneNumber: '33600000001@s.whatsapp.net' },
        { id: '222@lid' },
        '33600000003@s.whatsapp.net',
      ],
    });

    await Promise.resolve();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      groupId: 'group1@g.us',
      action: 'modify',
      participants: ['33600000001@s.whatsapp.net', '222@lid', '33600000003@s.whatsapp.net'],
    });
  });

  it('matches both id and phoneNumber in isAdmin', async () => {
    const metaSpy = jest.spyOn(transport, 'getGroupMetadata').mockResolvedValue({
      id: 'group1@g.us',
      participants: [{ id: '111@lid', phoneNumber: '33600000001@s.whatsapp.net', admin: 'admin' }],
    });

    await expect(transport.isAdmin('group1@g.us', '111@lid')).resolves.toBe(true);
    await expect(transport.isAdmin('group1@g.us', '33600000001@s.whatsapp.net')).resolves.toBe(
      true,
    );
    await expect(transport.isAdmin('group1@g.us', '999@s.whatsapp.net')).resolves.toBe(false);
    metaSpy.mockRestore();
  });

  it('awaits async sock.end during _cleanupPreviousSocket', async () => {
    let resolved = false;
    const endMock = jest.fn<(_err?: Error) => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            resolved = true;
            resolve();
          }, 10);
        }),
    );
    transport.sock = { ev: new EventEmitter(), end: endMock };

    await transport._cleanupPreviousSocket();
    expect(endMock).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(true);
    expect(transport.sock).toBeNull();
  });

  it('resolves phoneNumber before jid and id in groupService.updateGroup', async () => {
    const registerLid = jest
      .fn<(...args: unknown[]) => Promise<void>>()
      .mockResolvedValue(undefined);
    groupService.setContainer({
      has: (name: string) => name === 'userService',
      get: <T>() => ({ registerLid, resolveLid: jest.fn(async () => null) }) as T,
    });

    await groupService.updateGroup('group1@g.us', {
      subject: 'Test Group',
      participants: [{ id: '111@lid', phoneNumber: '33600000001@s.whatsapp.net', admin: 'admin' }],
    });

    expect(mockHSet).toHaveBeenCalledTimes(1);
    const payload = mockHSet.mock.calls[0][1] as Record<string, string>;
    expect(JSON.parse(payload.admins)).toEqual(['33600000001@s.whatsapp.net']);
    const members = JSON.parse(payload.members) as Array<{
      jid: string;
      lid: string;
      phoneNumber: string;
    }>;
    expect(members[0]).toMatchObject({
      jid: '33600000001@s.whatsapp.net',
      lid: '111@lid',
      phoneNumber: '33600000001@s.whatsapp.net',
    });
    expect(registerLid).toHaveBeenCalledWith('33600000001@s.whatsapp.net', '111@lid');
  });

  it('invalidates group cache on participant modify event', async () => {
    const invalidateSpy = jest.spyOn(groupService, 'invalidateCache').mockResolvedValue(undefined);
    const handler = new GroupHandler({
      sendText: jest.fn<(...args: unknown[]) => Promise<unknown>>().mockResolvedValue(undefined),
      getGroupMetadata: jest
        .fn<(...args: unknown[]) => Promise<{ id: string; participants: [] }>>()
        .mockResolvedValue({ id: 'group1@g.us', participants: [] }),
    });

    await handler.handleEvent({
      data: {
        groupId: 'group1@g.us',
        participants: ['33600000001@s.whatsapp.net'],
        action: 'modify',
        timestamp: Date.now(),
      },
    });

    expect(invalidateSpy).toHaveBeenCalledWith('group1@g.us');
    expect(mockRecordMemberEvent).toHaveBeenCalledWith(
      'group1@g.us',
      '33600000001@s.whatsapp.net',
      'modify',
    );
    invalidateSpy.mockRestore();
  });
});
