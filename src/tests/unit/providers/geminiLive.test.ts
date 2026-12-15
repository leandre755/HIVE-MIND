import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import type * as GenAI from '@google/genai';

type JsonRecord = Record<string, unknown>;
type TypedMock<Args extends unknown[], Result> = jest.MockedFunction<(...args: Args) => Result>;

const createTypedMock = <Args extends unknown[], Result>(
  impl?: (...args: Args) => Result,
): TypedMock<Args, Result> =>
  (impl
    ? jest.fn<(...args: Args) => Result>(impl)
    : jest.fn<(...args: Args) => Result>()) as unknown as TypedMock<Args, Result>;

const safeWriteFileMock = createTypedMock<[string, Buffer], Promise<void>>();
const safeUnlinkMock = createTypedMock<[string], Promise<void>>();
const safeReadFileBufferMock = createTypedMock<[string], Promise<Buffer>>();
const wavToOggMock = createTypedMock<[string], Promise<string>>();
const oggToPcmMock = createTypedMock<[string], Promise<Buffer>>();
const cleanupTempFilesMock = createTypedMock<string[], void>();

jest.unstable_mockModule('../../../utils/safeFs.js', () => ({
  safeWriteFile: safeWriteFileMock,
  safeUnlink: safeUnlinkMock,
  safeReadFileBuffer: safeReadFileBufferMock,
}));
jest.unstable_mockModule('../../../utils/audioConverter.js', () => ({
  wavToOgg: wavToOggMock,
  oggToPcm: oggToPcmMock,
  cleanupTempFiles: cleanupTempFilesMock,
}));

const { GeminiLiveProvider, HD_VOICES, createGeminiLiveProvider } =
  await import('../../../providers/geminiLive.js');
const { GeminiLiveAdapter } = await import('../../../providers/adapters/geminiLive.js');

type LiveConnectParams = GenAI.LiveConnectParameters;
type ProviderInstance = InstanceType<typeof GeminiLiveProvider>;

interface LiveSocketCallbacks {
  onopen: () => void;
  onmessage: (event: { data: string }) => void;
  onerror: (event: { message?: string }) => void;
  onclose: (event: { code?: number; reason?: string }) => void;
}

interface LiveWebSocketFactoryAccess {
  webSocketFactory: unknown;
}

const TEST_LIVE_MODEL = 'test-live-model';
const TEST_MODEL_OPT = { model: TEST_LIVE_MODEL };

const getApiVersion = (provider: ProviderInstance): string =>
  (provider.ai as unknown as { apiClient: { getApiVersion(): string } }).apiClient.getApiVersion();

const asServerMessage = (payload: unknown) => payload as unknown as GenAI.LiveServerMessage;

const makeTurnCompleteMsg = (parts: unknown[]) => ({
  serverContent: { modelTurn: { parts }, turnComplete: true },
});
const makeToolCallMsg = (functionCalls: unknown[]) => ({ toolCall: { functionCalls } });
const makeCancelMsg = (ids: string[]) => ({ toolCallCancellation: { ids } });
const makeFunctionCall = (id: string, name: string) => ({ id, name });

const createMockSession = (onSend?: () => void) => {
  const makeSender = () => createTypedMock<[unknown], void>().mockImplementation(() => onSend?.());
  const sendRealtimeInput = makeSender();
  const sendClientContent = makeSender();
  const sendToolResponse = createTypedMock<[unknown], void>();
  const close = createTypedMock<[], void>();
  const sessionObject = {
    sendRealtimeInput,
    sendClientContent,
    sendToolResponse,
    close,
  };
  return {
    sendRealtimeInput,
    sendClientContent,
    sendToolResponse,
    close,
    session: sessionObject as unknown as GenAI.Session,
    callbacks: null as LiveConnectParams['callbacks'] | null,
  };
};

const mockLiveConnect = (
  provider: ProviderInstance,
  messages: unknown[],
  afterFirstSend?: (callbacks: LiveConnectParams['callbacks']) => void,
) => {
  let sendCount = 0;
  const handle = createMockSession(() => {
    if (sendCount++ === 0 && afterFirstSend && handle.callbacks) {
      queueMicrotask(() => afterFirstSend(handle.callbacks!));
    }
  });
  jest
    .spyOn(provider.ai.live, 'connect')
    .mockImplementationOnce(async (params: LiveConnectParams) => {
      handle.callbacks = params.callbacks;
      params.callbacks.onopen?.();
      messages.forEach((msg) => params.callbacks.onmessage?.(asServerMessage(msg)));
      return handle.session;
    });
  return handle;
};

const createProvider = (
  options: Partial<ConstructorParameters<typeof GeminiLiveProvider>[1]> = {},
  apiKey = 'k',
) => new GeminiLiveProvider(apiKey, { model: TEST_LIVE_MODEL, ...options });
const emptyCloseEvent = {} as unknown as CloseEvent;

const registerGeminiLiveHooks = () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    safeWriteFileMock.mockReset().mockResolvedValue(undefined);
    safeUnlinkMock.mockReset().mockResolvedValue(undefined);
    safeReadFileBufferMock.mockReset();
    wavToOggMock.mockReset();
    oggToPcmMock.mockReset();
    cleanupTempFilesMock.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });
};

describe('GeminiLiveProvider — configuration, credential, and bounds validation', () => {
  registerGeminiLiveHooks();
  it('defaults apiVersion to v1beta, trims valid values, and honors v1alpha', () => {
    const defaultProvider = createProvider();
    const alphaProvider = createProvider({ apiVersion: 'v1alpha' });
    const blankVersionProvider = createProvider({ apiVersion: '   ' });
    const trimmedKeyProvider = createProvider({}, '  k  ');

    expect(getApiVersion(defaultProvider)).toBe('v1beta');
    expect(getApiVersion(alphaProvider)).toBe('v1alpha');
    expect(getApiVersion(blankVersionProvider)).toBe('v1beta');
    expect(getApiVersion(trimmedKeyProvider)).toBe('v1beta');
  });

  it('bounds timeoutMs to default for non-finite values and caps at Node 32-bit max', () => {
    const nonFiniteTimeoutProvider = createProvider({ timeoutMs: Infinity });
    const clampedTimeoutProvider = createProvider({ timeoutMs: 9e9 });

    expect(nonFiniteTimeoutProvider.timeoutMs).toBe(30_000);
    expect(clampedTimeoutProvider.timeoutMs).toBe(2_147_483_647);
  });

  it.each(['no_key', '   '])('throws Clé API Gemini error when constructor key is %j', (badKey) => {
    expect(() => createProvider({}, badKey)).toThrow('Clé API Gemini');
  });

  it('throws Aucun modèle fourni error when model option is whitespace', () => {
    expect(() => createProvider({ model: '  ' })).toThrow('Aucun modèle fourni');
  });

  it.each([
    { label: 'empty credentials', credentials: {} },
    { label: 'null credentials', credentials: null },
    { label: 'blank gemini key', credentials: { familles_ia: { gemini: ' ' } } },
    { label: 'sentinel no_key', credentials: { familles_ia: { gemini: 'no_key' } } },
  ])('createGeminiLiveProvider rejects $label', ({ credentials }) => {
    expect(() =>
      createGeminiLiveProvider(
        credentials as unknown as Parameters<typeof createGeminiLiveProvider>[0],
        TEST_MODEL_OPT,
      ),
    ).toThrow('Clé API Gemini');
  });

  it('createGeminiLiveProvider instantiates provider with trimmed valid credentials', () => {
    const provider = createGeminiLiveProvider({ familles_ia: { gemini: '  k  ' } }, TEST_MODEL_OPT);

    expect(getApiVersion(provider)).toBe('v1beta');
  });

  it('GeminiLiveAdapter.isAvailable reflects API key validity regardless of model presence', () => {
    expect(new GeminiLiveAdapter('no_key', TEST_MODEL_OPT).isAvailable()).toBe(false);
    expect(new GeminiLiveAdapter('k', {}).isAvailable()).toBe(true);
    expect(new GeminiLiveAdapter('k', TEST_MODEL_OPT).isAvailable()).toBe(true);
  });
});

describe('audio streaming, WAV generation, and tool calling', () => {
  registerGeminiLiveHooks();
  it('streams base64 PCM audio with audioStreamEnd, runs active tools, skips cancelled calls, and closes session', async () => {
    const toolHandler = createTypedMock<
      [GenAI.FunctionCall],
      Promise<JsonRecord>
    >().mockResolvedValueOnce({
      ok: true,
    });
    const provider = createProvider({ onToolCall: toolHandler, voice: HD_VOICES.PUCK });
    const handle = mockLiveConnect(provider, [
      makeToolCallMsg([]),
      makeCancelMsg(['c1']),
      makeToolCallMsg([makeFunctionCall('c1', 'skip'), makeFunctionCall('c2', 'ping')]),
      makeTurnCompleteMsg([{ text: 'hello' }]),
    ]);

    const response = await provider.processAudio(Buffer.from([1, 2]));

    expect(handle.sendRealtimeInput.mock.calls[0]?.[0]).toEqual({
      media: { mimeType: 'audio/pcm;rate=16000', data: 'AQI=' },
    });
    expect(handle.sendRealtimeInput.mock.calls[1]?.[0]).toEqual({ audioStreamEnd: true });
    expect(response.transcription).toBe('hello');
    expect(handle.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [{ name: 'ping', id: 'c2', response: { ok: true } }],
    });
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('writes a valid 24kHz 16-bit mono WAV header on textToSpeech and converts thrown tool errors into payloads', async () => {
    const toolHandler = createTypedMock<
      [GenAI.FunctionCall],
      Promise<JsonRecord>
    >().mockRejectedValueOnce(new Error('tool exploded'));
    const provider = createProvider({ onToolCall: toolHandler, voice: HD_VOICES.PUCK });
    const pcmPayload = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const handle = mockLiveConnect(provider, [
      makeToolCallMsg([makeFunctionCall('c3', 'boom')]),
      makeTurnCompleteMsg([{ inlineData: { data: pcmPayload.toString('base64') } }]),
    ]);

    const response = await provider.textToSpeech('bonjour');

    expect(response.filePath).toMatch(/gemini_tts_.*\.wav$/);
    const wavBuffer = safeWriteFileMock.mock.calls[0]?.[1];
    expect(wavBuffer?.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wavBuffer?.readUInt32LE(4)).toBe(40);
    expect(wavBuffer?.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wavBuffer?.readUInt32LE(24)).toBe(24000);
    expect(wavBuffer?.readUInt32LE(28)).toBe(48000);
    expect(wavBuffer?.subarray(44)).toEqual(pcmPayload);
    expect(handle.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [{ name: 'boom', id: 'c3', response: { error: 'tool exploded' } }],
    });
    expect(handle.close).toHaveBeenCalledTimes(1);
  });
});

describe('session teardown, socket failures, and connection deadlines', () => {
  registerGeminiLiveHooks();
  it('rejects empty audio buffers without opening a session', async () => {
    const provider = createProvider();

    await expect(provider.processAudio(Buffer.alloc(0))).rejects.toThrow('Buffer audio vide');
  });

  it('rejects blank text inputs without opening a session', async () => {
    const provider = createProvider();

    await expect(provider.textToSpeech('   ')).rejects.toThrow('Texte vide');
  });

  it('rejects when remote socket closes mid-turn and closes local session once', async () => {
    const provider = createProvider();
    const handle = mockLiveConnect(provider, [], (callbacks) =>
      callbacks.onclose?.(emptyCloseEvent),
    );

    await expect(provider.textToSpeech('closed')).rejects.toThrow('Session fermée');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('rejects when remote socket emits an error event and closes local session once', async () => {
    const provider = createProvider();
    const handle = mockLiveConnect(provider, [], (callbacks) =>
      callbacks.onerror?.({ message: 'socket boom' } as unknown as ErrorEvent),
    );

    await expect(provider.processAudio(Buffer.from([1]))).rejects.toThrow('socket boom');
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('rejects with LiveTimeoutError when turn stalls past timeoutMs and closes session', async () => {
    const provider = createProvider({ timeoutMs: 80 });
    const handle = mockLiveConnect(provider, []);

    await expect(provider.textToSpeech('timeout')).rejects.toThrow("Délai d'attente");
    expect(handle.close).toHaveBeenCalledTimes(1);
  });

  it('closes a connect() session that resolves after deadline expiry', async () => {
    const provider = createProvider({ timeoutMs: 80 });
    const lateHandle = createMockSession();
    const resolvers: Array<(session: GenAI.Session) => void> = [];
    jest
      .spyOn(provider.ai.live, 'connect')
      .mockReturnValueOnce(new Promise((resolve) => resolvers.push(resolve)));

    await expect(provider.textToSpeech('hs')).rejects.toThrow("Délai d'attente");
    await Promise.resolve(resolvers[0]?.(lateHandle.session));

    expect(lateHandle.close).toHaveBeenCalledTimes(1);
  });

  it('rejects immediately on pre-expired deadline (ms <= 0) and closes resolved session', async () => {
    const provider = createProvider({ timeoutMs: 80 });
    const lateHandle = createMockSession();
    jest.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValue(2000);
    jest.spyOn(provider.ai.live, 'connect').mockResolvedValueOnce(lateHandle.session);

    await expect(provider.textToSpeech('exp')).rejects.toThrow("Délai d'attente");
    expect(lateHandle.close).toHaveBeenCalledTimes(1);
  });
});

describe('real Live.connect() via injected webSocketFactory', () => {
  registerGeminiLiveHooks();
  it('closes pending WebSocket when setupComplete never arrives after onopen() with zero unhandled rejections', async () => {
    const provider = createProvider({ timeoutMs: 50 });
    const closeSpy = createTypedMock<[], void>();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
    const createSpy = createTypedMock<
      [string, unknown, LiveSocketCallbacks],
      unknown
    >().mockImplementation((_url, _headers, callbacks) => ({
      connect: () => callbacks.onopen(),
      send: createTypedMock<[string], void>(),
      close: closeSpy,
    }));
    (provider.ai.live as unknown as LiveWebSocketFactoryAccess).webSocketFactory = {
      create: createSpy,
    };

    process.on('unhandledRejection', onUnhandledRejection);
    try {
      await expect(provider.textToSpeech('stall')).rejects.toThrow("Délai d'attente");
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unhandledRejections).toEqual([]);
  });

  it('does not mask LiveTimeoutError when pending socket close() throws synchronously', async () => {
    const provider = createProvider({ timeoutMs: 50 });
    const closeSpy = createTypedMock<[], void>().mockImplementationOnce(() => {
      throw new Error('ws not open');
    });
    const createSpy = createTypedMock<
      [string, unknown, LiveSocketCallbacks],
      unknown
    >().mockImplementation((_url, _headers, callbacks) => ({
      connect: () => callbacks.onopen(),
      send: createTypedMock<[string], void>(),
      close: closeSpy,
    }));
    (provider.ai.live as unknown as LiveWebSocketFactoryAccess).webSocketFactory = {
      create: createSpy,
    };

    await expect(provider.textToSpeech('throw')).rejects.toThrow("Délai d'attente");
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('throws LiveTimeoutError from scoped webSocketFactory.create() if invoked after timeout', async () => {
    const provider = createProvider({ timeoutMs: 50 });
    const underlyingCreateSpy = createTypedMock<[], void>();
    (provider.ai.live as unknown as LiveWebSocketFactoryAccess).webSocketFactory = {
      create: underlyingCreateSpy,
    };
    const gateRef: { release?: () => void; latePromise?: Promise<void> } = {};
    jest.spyOn(provider.ai.live, 'connect').mockImplementationOnce(function (this: unknown) {
      const scopedFactory = (this as { webSocketFactory: { create: () => void } }).webSocketFactory;
      gateRef.latePromise = new Promise<void>((resolve) => {
        gateRef.release = resolve;
      }).then(() => scopedFactory.create());
      return gateRef.latePromise as unknown as Promise<GenAI.Session>;
    });

    await expect(provider.textToSpeech('late')).rejects.toThrow("Délai d'attente");
    gateRef.release?.();

    await expect(gateRef.latePromise).rejects.toThrow("Délai d'attente");
    expect(underlyingCreateSpy).not.toHaveBeenCalled();
  });

  it('closes pending WebSocket cleanly when connect hangs before onopen() and rejects on close', async () => {
    const provider = createProvider({ timeoutMs: 50 });
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
    const closeSpy = createTypedMock<[], void>();
    const createSpy = createTypedMock<
      [string, unknown, LiveSocketCallbacks],
      unknown
    >().mockImplementation((_url, _headers, callbacks) => {
      closeSpy.mockImplementationOnce(() => {
        queueMicrotask(() => callbacks.onclose({ code: 1006, reason: 'closed' }));
      });
      return {
        connect: () => {},
        send: createTypedMock<[string], void>(),
        close: closeSpy,
      };
    });
    (provider.ai.live as unknown as LiveWebSocketFactoryAccess).webSocketFactory = {
      create: createSpy,
    };

    process.on('unhandledRejection', onUnhandledRejection);
    try {
      await expect(provider.textToSpeech('pre-onopen-hang')).rejects.toThrow("Délai d'attente");
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }

    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(unhandledRejections).toEqual([]);
  });

  it('isolates concurrent calls on the same GeminiLiveProvider instance without mutating provider.ai.live', async () => {
    const provider = createProvider({ timeoutMs: 80 });
    const originalLive = provider.ai.live;
    const hangCloseSpy = createTypedMock<[], void>();
    const okCloseSpy = createTypedMock<[], void>();
    let socketCallCount = 0;

    const injectedFactory = {
      create: createTypedMock<[string, unknown, LiveSocketCallbacks], unknown>().mockImplementation(
        (_url, _headers, callbacks) => {
          socketCallCount++;
          if (socketCallCount === 1) {
            return {
              connect: () => callbacks.onopen(),
              send: createTypedMock<[string], void>(),
              close: hangCloseSpy,
            };
          }
          let sendCount = 0;
          return {
            connect: () => callbacks.onopen(),
            send: createTypedMock<[string], void>(() => {
              sendCount++;
              if (sendCount === 1) {
                callbacks.onmessage({ data: JSON.stringify({ setupComplete: {} }) });
              } else {
                callbacks.onmessage({
                  data: JSON.stringify(makeTurnCompleteMsg([{ text: 'concurrent ok' }])),
                });
              }
            }),
            close: okCloseSpy,
          };
        },
      ),
    };
    (provider.ai.live as unknown as LiveWebSocketFactoryAccess).webSocketFactory = injectedFactory;

    let hangClosedBeforeHealthyDone = false;
    const hangingPromise = provider.textToSpeech('hang');
    const healthyPromise = provider.textToSpeech('ok').then((response) => {
      hangClosedBeforeHealthyDone = hangCloseSpy.mock.calls.length > 0;
      return response;
    });

    const [hangOutcome, okOutcome] = await Promise.allSettled([hangingPromise, healthyPromise]);

    expect(provider.ai.live).toBe(originalLive);
    expect((provider.ai.live as unknown as LiveWebSocketFactoryAccess).webSocketFactory).toBe(
      injectedFactory,
    );
    expect(hangClosedBeforeHealthyDone).toBe(false);
    expect(hangOutcome).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({
        message: expect.stringContaining("Délai d'attente"),
      }),
    });
    expect(okOutcome).toMatchObject({
      status: 'fulfilled',
      value: expect.objectContaining({ transcription: 'concurrent ok' }),
    });
    expect(hangCloseSpy).toHaveBeenCalledTimes(1);
    expect(okCloseSpy).toHaveBeenCalledTimes(1);
  });
});

describe('tool call abort and cancellation', () => {
  registerGeminiLiveHooks();

  it('aborts synchronously cancelled tool handler and sends no tool response', async () => {
    const abortEvents: string[] = [];
    const activeHandleRef: { current?: ReturnType<typeof mockLiveConnect> } = {};
    const provider = createProvider({
      timeoutMs: 2000,
      onToolCall: (call, signal) => {
        abortEvents.push(`${call.name}:${signal.aborted}`);
        signal.addEventListener(
          'abort',
          () => abortEvents.push(`${call.name}:aborted:${signal.aborted}`),
          { once: true },
        );
        activeHandleRef.current?.callbacks?.onmessage?.(asServerMessage(makeCancelMsg(['c9'])));
        return new Promise(() => {});
      },
    });
    activeHandleRef.current = mockLiveConnect(provider, [
      makeToolCallMsg([makeFunctionCall('c9', 'sync')]),
      makeTurnCompleteMsg([{ text: 'after' }]),
    ]);

    const response = await provider.textToSpeech('hi');

    expect(response.transcription).toBe('after');
    expect(activeHandleRef.current.sendToolResponse).not.toHaveBeenCalled();
    expect(abortEvents).toEqual(['sync:false', 'sync:aborted:true']);
  });

  it('aborts hanging tool handler when turn timeout expires', async () => {
    const abortEvents: string[] = [];
    const provider = createProvider({
      timeoutMs: 120,
      onToolCall: (call, signal) => {
        abortEvents.push(`${call.name}:${signal.aborted}`);
        signal.addEventListener(
          'abort',
          () => abortEvents.push(`${call.name}:aborted:${signal.aborted}`),
          { once: true },
        );
        return new Promise(() => {});
      },
    });
    mockLiveConnect(provider, [
      makeToolCallMsg([makeFunctionCall('f1', 'slow1'), makeFunctionCall('f2', 'never')]),
    ]);

    await expect(provider.textToSpeech('hi')).rejects.toThrow("Délai d'attente");
    expect(abortEvents).toEqual(['slow1:false', 'slow1:aborted:true']);
  });

  it('aborts running tool handler when remote socket closes', async () => {
    const abortEvents: string[] = [];
    const provider = createProvider({
      onToolCall: (call, signal) => {
        abortEvents.push(`${call.name}:${signal.aborted}`);
        signal.addEventListener(
          'abort',
          () => abortEvents.push(`${call.name}:aborted:${signal.aborted}`),
          { once: true },
        );
        return new Promise(() => {});
      },
    });
    mockLiveConnect(provider, [makeToolCallMsg([makeFunctionCall('f3', 'sock')])], (callbacks) =>
      callbacks.onclose?.(emptyCloseEvent),
    );

    await expect(provider.textToSpeech('hi')).rejects.toThrow('Session fermée');
    expect(abortEvents).toEqual(['sock:false', 'sock:aborted:true']);
  });

  it('filters cancelled responses in a multi-tool batch while sending surviving tool responses', async () => {
    const abortEvents: string[] = [];
    const batchHandleRef: { current?: ReturnType<typeof mockLiveConnect> } = {};
    const provider = createProvider({
      timeoutMs: 2000,
      onToolCall: (call, signal) => {
        abortEvents.push(`${call.name}:${signal.aborted}`);
        if (call.name === 'fast' || call.name === 'late') {
          return Promise.resolve({ n: call.id });
        }
        signal.addEventListener(
          'abort',
          () => abortEvents.push(`${call.name}:aborted:${signal.aborted}`),
          { once: true },
        );
        queueMicrotask(() =>
          batchHandleRef.current?.callbacks?.onmessage?.(
            asServerMessage(makeCancelMsg(['b1', 'b2'])),
          ),
        );
        return new Promise(() => {});
      },
    });
    batchHandleRef.current = mockLiveConnect(provider, [
      makeToolCallMsg([
        makeFunctionCall('b1', 'fast'),
        makeFunctionCall('b2', 'hang'),
        makeFunctionCall('b3', 'late'),
      ]),
      makeTurnCompleteMsg([{ text: 'ok' }]),
    ]);

    const response = await provider.textToSpeech('go');

    expect(response.transcription).toBe('ok');
    expect(batchHandleRef.current.sendToolResponse).toHaveBeenCalledWith({
      functionResponses: [{ name: 'late', id: 'b3', response: { n: 'b3' } }],
    });
    expect(abortEvents).toEqual(['fast:false', 'hang:false', 'hang:aborted:true', 'late:false']);
  });
});

describe('GeminiLiveAdapter cleanup, model override, and transcription', () => {
  registerGeminiLiveHooks();

  const emptyLiveResponse = {
    audioParts: [],
    audioBuffer: null,
    transcription: '',
    emotion: null,
  };

  it('cleans up temp WAV when wavToOgg fails during synthesize', async () => {
    const adapter = new GeminiLiveAdapter('k', TEST_MODEL_OPT);
    jest
      .spyOn(adapter.provider!, 'textToSpeech')
      .mockResolvedValue({ ...emptyLiveResponse, filePath: '/t.wav' });
    wavToOggMock.mockRejectedValueOnce(new Error('ffmpeg fail'));

    await expect(adapter.synthesize('x')).rejects.toThrow('ffmpeg fail');
    expect(cleanupTempFilesMock.mock.calls).toEqual([['/t.wav']]);
  });

  it('cleans up temp WAV and OGG when reading OGG output fails during synthesize', async () => {
    const adapter = new GeminiLiveAdapter('k', TEST_MODEL_OPT);
    jest
      .spyOn(adapter.provider!, 'textToSpeech')
      .mockResolvedValue({ ...emptyLiveResponse, filePath: '/t.wav' });
    wavToOggMock.mockResolvedValueOnce('/t.ogg');
    safeReadFileBufferMock.mockRejectedValueOnce(new Error('read fail'));

    await expect(adapter.synthesize('x')).rejects.toThrow('read fail');
    expect(cleanupTempFilesMock.mock.calls).toEqual([['/t.wav'], ['/t.ogg']]);
  });

  it('rejects synthesize when provider is not initialized without model option', async () => {
    const adapterWithoutModel = new GeminiLiveAdapter(' trimmed \n', {});

    await expect(adapterWithoutModel.synthesize('x')).rejects.toThrow(
      'GeminiLive provider not initialized',
    );
    expect(adapterWithoutModel.apiKey).toBe('trimmed');
  });

  it('supports per-call model override in synthesize even when default model was omitted', async () => {
    const adapterWithoutModel = new GeminiLiveAdapter(' trimmed \n', {});
    const protoSpy = jest
      .spyOn(GeminiLiveProvider.prototype, 'textToSpeech')
      .mockResolvedValueOnce({ ...emptyLiveResponse, filePath: '/m2.wav' });
    wavToOggMock.mockResolvedValueOnce('/m2.ogg');
    safeReadFileBufferMock.mockResolvedValueOnce(Buffer.from('ogg'));

    const result = await adapterWithoutModel.synthesize('x', { model: 'm2' });

    expect(protoSpy).toHaveBeenCalledTimes(1);
    expect(result.filePath).toBe('/m2.ogg');
  });

  it('transcribes audio files via oggToPcm -> processAudio and returns normalized metadata', async () => {
    const adapter = new GeminiLiveAdapter('k', TEST_MODEL_OPT);
    oggToPcmMock.mockResolvedValueOnce(Buffer.from([1, 2]));
    jest
      .spyOn(adapter.provider!, 'processAudio')
      .mockResolvedValueOnce({ ...emptyLiveResponse, transcription: 'ok' });

    const result = await adapter.transcribe('/in.ogg');

    expect(result.transcription).toBe('ok');
    expect(result.emotion).toBeNull();
    expect(result.provider).toBe('gemini-live');
  });
});

describe('GeminiLiveProvider regression tests (WAV cleanup & empty-queue wakeups)', () => {
  registerGeminiLiveHooks();

  it('cleans up partial WAV without masking safeWriteFile rejection', async () => {
    const provider = createProvider();
    mockLiveConnect(provider, [
      makeTurnCompleteMsg([{ inlineData: { data: Buffer.from([1, 2]).toString('base64') } }]),
    ]);
    safeWriteFileMock.mockRejectedValueOnce(new Error('ENOSPC: no space left'));
    safeUnlinkMock.mockRejectedValueOnce(new Error('ENOENT'));

    await expect(provider.textToSpeech('hello')).rejects.toThrow('ENOSPC: no space left');
    expect(safeUnlinkMock).toHaveBeenCalledTimes(1);
    expect(safeUnlinkMock.mock.calls[0]?.[0]).toMatch(/gemini_tts_.*\.wav$/);
  });

  it('does not count empty-queue wakeups toward MAX_TURN_MESSAGES', async () => {
    const provider = createProvider();
    const state = {
      error: null as Error | null,
      closed: false,
      wakeup: null as (() => void) | null,
    };
    const queue: GenAI.LiveServerMessage[] = [];
    const context = {
      queue,
      cancelledIds: new Set<string>(),
      aborts: new Map<string, AbortController>(),
      deadlineMs: Date.now() + 10_000,
      state,
      session: createMockSession().session,
    };

    const waitPromise = (
      provider as unknown as {
        _waitForResponse: (ctx: typeof context) => Promise<{ transcription: string }>;
      }
    )._waitForResponse(context);

    for (let i = 0; i < 10_005;) {
      await Promise.resolve();
      const cb = state.wakeup;
      if (cb) {
        state.wakeup = null;
        cb();
        i++;
      }
    }
    while (!state.wakeup) {
      await Promise.resolve();
    }
    queue.push(asServerMessage(makeTurnCompleteMsg([{ text: 'done' }])));
    state.wakeup();

    const res = await waitPromise;
    expect(res.transcription).toBe('done');
  });

  it('rejects with LiveTimeoutError when turnComplete is queued after deadlineMs', async () => {
    const provider = createProvider();
    const state = {
      error: null as Error | null,
      closed: false,
      wakeup: null as (() => void) | null,
    };
    const context = {
      queue: [asServerMessage(makeTurnCompleteMsg([{ text: 'late' }]))],
      cancelledIds: new Set<string>(),
      aborts: new Map<string, AbortController>(),
      deadlineMs: Date.now() - 10,
      state,
      session: createMockSession().session,
    };

    const waitPromise = (
      provider as unknown as {
        _waitForResponse: (ctx: typeof context) => Promise<{ transcription: string }>;
      }
    )._waitForResponse(context);

    await expect(waitPromise).rejects.toThrow("Délai d'attente Live API dépassé");
  });
});
