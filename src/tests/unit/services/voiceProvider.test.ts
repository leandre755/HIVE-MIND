import { jest, describe, it, expect, beforeEach } from '@jest/globals';

type TypedMock<Args extends unknown[], Result> = jest.MockedFunction<(...args: Args) => Result>;
const createTypedMock = <Args extends unknown[], Result>(
  impl?: (...args: Args) => Result,
): TypedMock<Args, Result> =>
  (impl
    ? jest.fn<(...args: Args) => Result>(impl)
    : jest.fn<(...args: Args) => Result>()) as unknown as TypedMock<Args, Result>;

const safeReadFileSyncMock = createTypedMock<[string, string], string>();
const actualSafeFs = await import('../../../utils/safeFs.js');

jest.unstable_mockModule('../../../utils/safeFs.js', () => ({
  ...actualSafeFs,
  safeReadFileSync: safeReadFileSyncMock,
}));

const { VoiceProvider } = await import('../../../services/voice/voiceProvider.js');

describe('VoiceProvider.healthCheck', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    safeReadFileSyncMock.mockReturnValue(JSON.stringify({ familles_ia: { gemini: 'test-key' } }));
  });

  it('reports gemini_live as unavailable when key-only without live_model or tts_models route', async () => {
    const provider = new VoiceProvider({ tts_models: [] });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('unavailable');
  });

  it('reports gemini_live as available when live_model is configured', async () => {
    const provider = new VoiceProvider({ live_model: 'gemini-2.5-flash-native-audio-preview' });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('available');
  });

  it('reports gemini_live as available when tts_models has a gemini_live entry with non-empty model', async () => {
    const provider = new VoiceProvider({
      tts_models: [{ provider: 'gemini_live', model: 'gemini-live-test', priority: 1 }],
    });
    const health = await provider.healthCheck();

    expect(health.tts.gemini_live).toBe('available');
  });
});
