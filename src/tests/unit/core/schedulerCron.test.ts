import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';

type TypedMock<Args extends unknown[], Result> = jest.MockedFunction<(...args: Args) => Result>;
const createTypedMock = <Args extends unknown[], Result>() =>
  jest.fn<(...args: Args) => Result>() as unknown as TypedMock<Args, Result>;

const rescheduleReminderMock = createTypedMock<[string, Date], Promise<void>>();
const markReminderSentMock = createTypedMock<[string], Promise<void>>();
const getPendingRemindersMock = createTypedMock<[], Promise<unknown[]>>();
const mockDatabase = {
  rescheduleReminder: rescheduleReminderMock,
  markReminderSent: markReminderSentMock,
  getPendingReminders: getPendingRemindersMock,
};

jest.unstable_mockModule('../../../services/supabase.js', () => ({
  default: mockDatabase,
  db: mockDatabase,
  supabase: null,
}));

const { SchedulerHandler } = await import('../../../core/handlers/schedulerHandler.js');

interface SchedulerDoc {
  context_id: string;
  key: string;
}

interface SchedulerEvent {
  message: string;
  cron?: string;
}

interface SupabaseClientLike {
  from(table: string): {
    insert: TypedMock<[unknown], Promise<unknown>>;
  };
}

interface SchedulerHandlerInternals {
  _rescheduleCronReminder(reminderId: string, remindAt: string, cronExpr: string): Promise<void>;
  _createReminderFromEvent(
    doc: SchedulerDoc,
    event: SchedulerEvent,
    client: SupabaseClientLike,
  ): Promise<boolean>;
  _parseReminderMessage(message: string): { actualMessage: string; cronExpr: string | null };
  _handleReminderCheck(): Promise<void>;
  _executeBanCommand(chatId: string, actualMessage: string): Promise<void>;
}

describe('SchedulerHandler cron-parser v5 integration', () => {
  const originalTz = process.env.TZ;

  beforeEach(() => {
    jest.clearAllMocks();
    rescheduleReminderMock.mockResolvedValue(undefined);
    markReminderSentMock.mockResolvedValue(undefined);
    getPendingRemindersMock.mockResolvedValue([]);
  });

  afterEach(() => {
    if (originalTz === undefined) {
      Reflect.deleteProperty(process.env, 'TZ');
    } else {
      process.env.TZ = originalTz;
    }
  });

  it('computes next recurring UTC timestamp under non-UTC TZ', async () => {
    process.env.TZ = 'America/New_York';
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;

    await handler._rescheduleCronReminder('r1', '2026-01-01T00:00:00.000Z', '0 9 * * *');

    expect(markReminderSentMock).not.toHaveBeenCalled();
    expect(rescheduleReminderMock).toHaveBeenCalledTimes(1);
    expect(rescheduleReminderMock.mock.calls[0]?.[0]).toBe('r1');
    expect(rescheduleReminderMock.mock.calls[0]?.[1].toISOString()).toBe(
      '2026-01-01T09:00:00.000Z',
    );
  });

  it('falls back to markReminderSent when cron expression is invalid', async () => {
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;

    await handler._rescheduleCronReminder('r2', '2026-01-01T00:00:00.000Z', 'bad cron');

    expect(rescheduleReminderMock).not.toHaveBeenCalled();
    expect(markReminderSentMock).toHaveBeenCalledTimes(1);
    expect(markReminderSentMock).toHaveBeenCalledWith('r2');
  });

  it('falls back to markReminderSent when remindAt causes an invalid-date TypeError', async () => {
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;

    await handler._rescheduleCronReminder('r3', 'not-a-date', '0 9 * * *');

    expect(rescheduleReminderMock).not.toHaveBeenCalled();
    expect(markReminderSentMock).toHaveBeenCalledTimes(1);
    expect(markReminderSentMock).toHaveBeenCalledWith('r3');
  });

  it('inserts a UTC-normalized cron reminder row when event cron is valid', async () => {
    process.env.TZ = 'America/New_York';
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;
    const insertMock = createTypedMock<[unknown], Promise<unknown>>().mockResolvedValue({});
    const client: SupabaseClientLike = { from: () => ({ insert: insertMock }) };

    const created = await handler._createReminderFromEvent(
      { context_id: 'c1', key: 'k' },
      { message: 'Standup', cron: '0 9 * * *' },
      client,
    );

    expect(created).toBe(true);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(insertMock).toHaveBeenCalledWith({
      context_id: 'c1',
      message: '[WS: k] [CRON: 0 9 * * *] Standup',
      sent: false,
      remind_at: expect.stringMatching(/T09:00:00\.000Z/),
    });
    const insertedRow = insertMock.mock.calls[0]?.[0] as { message: string };
    expect(insertedRow.message.startsWith('[WS: k] [CRON: 0 9 * * *]')).toBe(true);
  });

  it('skips reminder creation when event cron expression is invalid', async () => {
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;
    const insertMock = createTypedMock<[unknown], Promise<unknown>>().mockResolvedValue({});
    const client: SupabaseClientLike = { from: () => ({ insert: insertMock }) };

    const created = await handler._createReminderFromEvent(
      { context_id: 'c1', key: 'k' },
      { message: 'Bad', cron: 'invalid' },
      client,
    );

    expect(created).toBe(false);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('parses and reschedules recurring reminder when workspace key contains ]', async () => {
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;
    const insertMock = createTypedMock<[unknown], Promise<unknown>>().mockResolvedValue({});
    const client: SupabaseClientLike = { from: () => ({ insert: insertMock }) };

    const created = await handler._createReminderFromEvent(
      { context_id: 'c1', key: 'team]x' },
      { message: 'Standup', cron: '0 9 * * *' },
      client,
    );

    expect(created).toBe(true);
    const insertedRow = insertMock.mock.calls[0]?.[0] as { message: string; remind_at: string };
    expect(insertedRow.message).toBe('[WS: team\\]x] [CRON: 0 9 * * *] Standup');

    const parsed = handler._parseReminderMessage(insertedRow.message);
    expect(parsed).toEqual({ actualMessage: 'Standup', cronExpr: '0 9 * * *' });

    await handler._rescheduleCronReminder('r-bracket', insertedRow.remind_at, parsed.cronExpr!);
    expect(rescheduleReminderMock).toHaveBeenCalledTimes(1);
    expect(rescheduleReminderMock.mock.calls[0]?.[0]).toBe('r-bracket');
  });

  it('does not parse [CRON: ...] inside message body as cron and handles trailing backslash in key', async () => {
    const handler = new SchedulerHandler(null) as unknown as SchedulerHandlerInternals;

    expect(
      handler._parseReminderMessage('[WS: k] Read note ] [CRON: 0 9 * * *] quoted text'),
    ).toEqual({
      actualMessage: 'Read note ] [CRON: 0 9 * * *] quoted text',
      cronExpr: null,
    });

    const insertMock = createTypedMock<[unknown], Promise<unknown>>().mockResolvedValue({});
    const client: SupabaseClientLike = { from: () => ({ insert: insertMock }) };
    await handler._createReminderFromEvent(
      { context_id: 'c1', key: 'a\\' },
      { message: 'Check', cron: '0 9 * * *' },
      client,
    );
    const insertedRow = insertMock.mock.calls[0]?.[0] as { message: string };
    expect(insertedRow.message).toBe('[WS: a\\\\] [CRON: 0 9 * * *] Check');
    expect(handler._parseReminderMessage(insertedRow.message)).toEqual({
      actualMessage: 'Check',
      cronExpr: '0 9 * * *',
    });
  });

  it('keeps the technical cause of a failed planned ban out of the chat', async () => {
    const sendTextMock = createTypedMock<[string, string], Promise<void>>().mockResolvedValue(
      undefined,
    );
    const banUserMock = createTypedMock<[string, string], Promise<void>>().mockRejectedValue(
      new Error('ECONNRESET 10.0.0.4:5432'),
    );
    const handler = new SchedulerHandler({
      sendText: sendTextMock,
      banUser: banUserMock,
    } as unknown as ConstructorParameters<
      typeof SchedulerHandler
    >[0]) as unknown as SchedulerHandlerInternals;
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await handler._executeBanCommand('group@g.us', 'COMMAND:BAN_USER:22500@s.whatsapp.net|spam');

      expect(sendTextMock).toHaveBeenCalledWith('group@g.us', '⚠️ Échec du ban planifié.');
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('ECONNRESET'));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('strips [WS: ...] prefix for non-cron reminders in _handleReminderCheck', async () => {
    const sendTextMock = createTypedMock<[string, string], Promise<void>>().mockResolvedValue(
      undefined,
    );
    const handler = new SchedulerHandler({
      sendText: sendTextMock,
    } as unknown as ConstructorParameters<
      typeof SchedulerHandler
    >[0]) as unknown as SchedulerHandlerInternals;
    getPendingRemindersMock.mockResolvedValueOnce([
      {
        id: 'r-ws-1',
        chat_id: 'chat-1',
        message: '[WS: k] One-off reminder',
        remind_at: '2026-01-01T09:00:00.000Z',
      },
    ]);

    await handler._handleReminderCheck();

    expect(sendTextMock).toHaveBeenCalledTimes(1);
    expect(sendTextMock).toHaveBeenCalledWith('chat-1', '⏰ Rappel: One-off reminder');
    expect(markReminderSentMock).toHaveBeenCalledWith('r-ws-1');
    expect(rescheduleReminderMock).not.toHaveBeenCalled();
  });

  it('preserves malformed [WS: message without unescaped ] in _handleReminderCheck', async () => {
    const sendTextMock = createTypedMock<[string, string], Promise<void>>().mockResolvedValue(
      undefined,
    );
    const handler = new SchedulerHandler({
      sendText: sendTextMock,
    } as unknown as ConstructorParameters<
      typeof SchedulerHandler
    >[0]) as unknown as SchedulerHandlerInternals;
    getPendingRemindersMock.mockResolvedValueOnce([
      {
        id: 'r-ws-unclosed',
        chat_id: 'chat-1',
        message: '[WS: unclosed reminder',
        remind_at: '2026-01-01T09:00:00.000Z',
      },
    ]);

    await handler._handleReminderCheck();

    expect(sendTextMock).toHaveBeenCalledTimes(1);
    expect(sendTextMock).toHaveBeenCalledWith('chat-1', '⏰ Rappel: [WS: unclosed reminder');
    expect(markReminderSentMock).toHaveBeenCalledWith('r-ws-unclosed');
    expect(rescheduleReminderMock).not.toHaveBeenCalled();
  });
});
