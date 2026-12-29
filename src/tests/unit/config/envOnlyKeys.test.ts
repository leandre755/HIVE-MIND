// Les clés viennent de l'environnement : chaque consommateur doit les y trouver seul.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const { VoiceProvider } = await import('../../../services/voice/voiceProvider.js');
const { HuggingFaceAdapter } = await import('../../../providers/adapters/huggingface.js');
const { GeminiLiveProvider } = await import('../../../providers/geminiLive.js');
const { journalGenerator } =
  await import('../../../plugins/tools/daily_pulse/journal_generator.js');
const { default: dailyPulse } = await import('../../../plugins/tools/daily_pulse/index.js');
const { safeExistsSync, safeReadFileSyncBuffer, safeUnlinkSync, safeWriteFileSync } =
  await import('../../../utils/safeFs.js');

const KEY_PREFIXES = ['GEMINI_KEY', 'MINIMAX_KEY', 'HUGGINGFACE_KEY'];
const KEY_NAMES = [
  'HF_TOKEN',
  ...KEY_PREFIXES.flatMap((prefix) => [
    prefix,
    ...[1, 2, 3, 4, 5, 6, 7].map((i) => `${prefix}_${i}`),
  ]),
];

/** 0,2 s de silence au format du modèle : PCM 16 bits, 24 kHz, mono. */
function writeSilentWav(): string {
  const data = Buffer.alloc(9600);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24_000, 24);
  header.writeUInt32LE(48_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  const path = join(tmpdir(), `journal-${randomUUID()}.wav`);
  safeWriteFileSync(path, Buffer.concat([header, data]));
  return path;
}

interface Availability {
  isAvailable(): boolean;
}

function voiceAdapter(name: string): Availability {
  const voice = new VoiceProvider({});
  const { adapters } = voice as unknown as { adapters: Map<string, Availability> };
  return adapters.get(name) as Availability;
}

describe('Keys come from the environment alone', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    KEY_NAMES.forEach((name) => Reflect.deleteProperty(process.env, name));
  });

  afterEach(() => {
    process.env = { ...saved };
    jest.restoreAllMocks();
  });

  it.each([
    ['gemini', 'GEMINI_KEY'],
    ['minimax', 'MINIMAX_KEY_1'],
  ])('gives the %s voice the key of %s', (adapter, variable) => {
    expect(voiceAdapter(adapter).isAvailable()).toBe(false);
    Reflect.set(process.env, variable, 'key-from-env');
    expect(voiceAdapter(adapter).isAvailable()).toBe(true);
  });

  it('gives Hugging Face a numbered key', () => {
    expect(new HuggingFaceAdapter().client).toBeNull();
    process.env.HUGGINGFACE_KEY_2 = 'hf_from_env';
    expect(new HuggingFaceAdapter().client).not.toBeNull();
  });

  it('produces the daily journal as an OGG voice note with the Gemini key', async () => {
    process.env.GEMINI_KEY = 'key-from-env';
    const wavPath = writeSilentWav();
    const speak = jest
      .spyOn(GeminiLiveProvider.prototype, 'textToSpeech')
      .mockResolvedValue({ filePath: wavPath } as never);

    const audioPath = (await journalGenerator.produceAudio('Bonjour')) as string;

    expect(speak).toHaveBeenCalledWith('Bonjour');
    expect(audioPath).toMatch(/\.ogg$/);
    const audio = safeReadFileSyncBuffer(audioPath);
    safeUnlinkSync(audioPath);
    expect(audio.subarray(0, 4).toString()).toBe('OggS');
    expect(audio.includes('OpusHead')).toBe(true);
    expect(safeExistsSync(wavPath)).toBe(false);
  }, 30_000); // premier lancement de ffmpeg lent sur Windows

  it('removes the voice note of the journal once it is sent', async () => {
    const audioPath = writeSilentWav();
    jest.spyOn(journalGenerator, 'generateDailyScript').mockResolvedValue('script');
    jest.spyOn(journalGenerator, 'produceAudio').mockResolvedValue(audioPath);
    const sendVoiceNote = jest.fn(async () => {
      expect(safeExistsSync(audioPath)).toBe(true);
    });
    const transport = { sendText: jest.fn(async () => undefined), sendVoiceNote };

    await dailyPulse.execute({}, { chatId: 'chat', transport }, 'generate_daily_pulse');

    expect(sendVoiceNote).toHaveBeenCalledTimes(1);
    expect(safeExistsSync(audioPath)).toBe(false);
  });
});
