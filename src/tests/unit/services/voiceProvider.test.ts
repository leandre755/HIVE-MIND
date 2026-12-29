import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type TypedMock<Args extends unknown[], Result> = jest.MockedFunction<(...args: Args) => Result>;
const createTypedMock = <Args extends unknown[], Result>(
  impl?: (...args: Args) => Result,
): TypedMock<Args, Result> =>
  (impl
    ? jest.fn<(...args: Args) => Result>(impl)
    : jest.fn<(...args: Args) => Result>()) as unknown as TypedMock<Args, Result>;

const actualSafeFs = await import('../../../utils/safeFs.js');
// La configuration est lue pour de vrai à l'import ; chaque test fixe ensuite sa réponse.
const safeReadFileSyncMock = createTypedMock<[string, BufferEncoding], string>((path, encoding) =>
  actualSafeFs.safeReadFileSync(path, encoding),
);

jest.unstable_mockModule('../../../utils/safeFs.js', () => ({
  ...actualSafeFs,
  safeReadFileSync: safeReadFileSyncMock,
}));

const { VoiceProvider } = await import('../../../services/voice/voiceProvider.js');
const { envResolver } = await import('../../../services/envResolver.js');

describe('VoiceProvider.healthCheck & quota alignment', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    safeReadFileSyncMock.mockReturnValue(JSON.stringify({ familles_ia: { gemini: 'test-key' } }));
  });

  it('reports gemini_live as unavailable when key-only without tts_models route', async () => {
    const provider = new VoiceProvider({ tts_models: [] });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('unavailable');
  });

  it('reports gemini_live as unavailable when live_model is set without tts_models route', async () => {
    const provider = new VoiceProvider({ live_model: 'gemini-2.5-flash-native-audio-preview' });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('unavailable');
  });

  it('handles malformed null entries in tts_models without throwing', async () => {
    const provider = new VoiceProvider({
      tts_models: [null as unknown as { provider: string; model: string; priority: number }],
    });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('unavailable');
  });

  it('reports gemini_live as available when tts_models has a gemini_live entry without quotaManager', async () => {
    const provider = new VoiceProvider({
      tts_models: [{ provider: 'gemini_live', model: 'gemini-live-test', priority: 1 }],
    });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('available');
  });

  it('checks envResolver keys for gemini_live or gemini when quotaManager is configured', async () => {
    const getKeysSpy = jest
      .spyOn(envResolver, 'getAvailableKeysForProvider')
      .mockImplementation((p: string) => (p === 'gemini' ? [1] : []));
    const quotaManager = {
      getAvailableKeyForModel: createTypedMock<[string, string], Promise<number | null>>(
        async () => 1,
      ),
      recordUsage: createTypedMock<[string, string, number, number], Promise<void>>(async () => {}),
    };
    const provider = new VoiceProvider(
      { tts_models: [{ provider: 'gemini_live', model: 'gemini-live-test', priority: 1 }] },
      quotaManager,
    );

    expect((await provider.healthCheck()).tts.gemini_live).toBe('available');

    getKeysSpy.mockReturnValue([]);
    expect((await provider.healthCheck()).tts.gemini_live).toBe('unavailable');
  });

  it('aligns quotaManager provider key with gemini when gemini_live has no dedicated keys', async () => {
    jest
      .spyOn(envResolver, 'getAvailableKeysForProvider')
      .mockImplementation((p: string) => (p === 'gemini' ? [2] : []));
    const quotaManager = {
      getAvailableKeyForModel: createTypedMock<[string, string], Promise<number | null>>(
        async () => 2,
      ),
      recordUsage: createTypedMock<[string, string, number, number], Promise<void>>(async () => {}),
    };
    const provider = new VoiceProvider(
      { tts_models: [{ provider: 'gemini_live', model: 'gemini-live-test', priority: 1 }] },
      quotaManager,
    );

    const adapter = (
      provider as unknown as {
        adapters: Map<string, { synthesize: jest.Mock }>;
      }
    ).adapters.get('gemini_live')!;
    jest.spyOn(adapter, 'synthesize').mockResolvedValueOnce({
      audioBuffer: Buffer.from([1]),
      format: 'ogg',
    } as never);

    const res = await provider.textToSpeech('hello');
    expect(res?.format).toBe('ogg');
    expect(quotaManager.getAvailableKeyForModel).toHaveBeenCalledWith('gemini-live-test', 'gemini');
    expect(quotaManager.recordUsage).toHaveBeenCalledWith('gemini', 'gemini-live-test', 0, 2);
  });

  it('uses gemini_live quota provider key when dedicated gemini_live keys exist', async () => {
    jest
      .spyOn(envResolver, 'getAvailableKeysForProvider')
      .mockImplementation((p: string) => (p === 'gemini_live' ? [1] : []));
    const quotaManager = {
      getAvailableKeyForModel: createTypedMock<[string, string], Promise<number | null>>(
        async () => 1,
      ),
      recordUsage: createTypedMock<[string, string, number, number], Promise<void>>(async () => {}),
    };
    const provider = new VoiceProvider(
      { tts_models: [{ provider: 'gemini_live', model: 'gemini-live-test', priority: 1 }] },
      quotaManager,
    );

    const adapter = (
      provider as unknown as {
        adapters: Map<string, { synthesize: jest.Mock }>;
      }
    ).adapters.get('gemini_live')!;
    jest.spyOn(adapter, 'synthesize').mockResolvedValueOnce({
      audioBuffer: Buffer.from([1]),
      format: 'ogg',
    } as never);

    await provider.textToSpeech('hello');
    expect(quotaManager.getAvailableKeyForModel).toHaveBeenCalledWith(
      'gemini-live-test',
      'gemini_live',
    );
    expect(quotaManager.recordUsage).toHaveBeenCalledWith('gemini_live', 'gemini-live-test', 0, 1);
  });

  it('trims whitespace-padded model for quota lookup, recordUsage, and adapter.synthesize', async () => {
    jest
      .spyOn(envResolver, 'getAvailableKeysForProvider')
      .mockImplementation((p: string) => (p === 'gemini' ? [1] : []));
    const quotaManager = {
      getAvailableKeyForModel: createTypedMock<[string, string], Promise<number | null>>(
        async () => 1,
      ),
      recordUsage: createTypedMock<[string, string, number, number], Promise<void>>(async () => {}),
    };
    const provider = new VoiceProvider(
      {
        tts_models: [
          { provider: 'gemini_live', model: ' gemini-3.1-flash-live-preview ', priority: 1 },
        ],
      },
      quotaManager,
    );

    const adapter = (
      provider as unknown as {
        adapters: Map<string, { synthesize: jest.Mock }>;
      }
    ).adapters.get('gemini_live')!;
    const synthSpy = jest.spyOn(adapter, 'synthesize').mockResolvedValueOnce({
      audioBuffer: Buffer.from([1]),
      format: 'ogg',
    } as never);

    const res = await provider.textToSpeech('hello');
    expect(res?.model).toBe('gemini-3.1-flash-live-preview');
    expect(quotaManager.getAvailableKeyForModel).toHaveBeenCalledWith(
      'gemini-3.1-flash-live-preview',
      'gemini',
    );
    expect(quotaManager.recordUsage).toHaveBeenCalledWith(
      'gemini',
      'gemini-3.1-flash-live-preview',
      0,
      1,
    );
    expect(synthSpy).toHaveBeenCalledWith(
      'hello',
      expect.objectContaining({ model: 'gemini-3.1-flash-live-preview' }),
    );
  });
});
