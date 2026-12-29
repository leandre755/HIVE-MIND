import { afterAll, afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AdapterEmbedResult } from '../../../providers/types.js';
import type { AuditedCall } from '../../../services/evaluation/audit/buildCallRecord.js';
import type { EvaluationSettings } from '../../../services/evaluation/evaluationSettings.js';
import {
  safeMkdirSync,
  safeRemoveDirectorySync,
  safeWriteFileSync,
} from '../../../utils/safeFs.js';

const transcribe = jest.fn<(request: { model: string }) => Promise<{ text: string }>>();
jest.unstable_mockModule('groq-sdk', () => ({
  Groq: class {
    audio = { transcriptions: { create: transcribe } };
  },
}));

const { config } = await import('../../../config/index.js');
const { providerRouter } = await import('../../../providers/index.js');
const { EmbeddingsService } = await import('../../../services/ai/EmbeddingsService.js');
const { MultimodalEmbeddingService } =
  await import('../../../services/ai/MultimodalEmbeddingService.js');
const { runAsAgent } = await import('../../../services/evaluation/agentContext.js');
const { auditEgress } = await import('../../../services/evaluation/auditEgress.js');
const { auditTrail } = await import('../../../services/evaluation/audit/AuditTrail.js');
const { MediaIndexer } = await import('../../../services/media/MediaIndexer.js');
const { GroqTranscriptionService } = await import('../../../services/transcription/groqSTT.js');
const { MinimaxVoiceService } = await import('../../../services/voice/minimax.js');
const { VoiceProvider } = await import('../../../services/voice/voiceProvider.js');

const EMAIL = 'awa.diop@example.com';
const TEXT = `Écris à ${EMAIL}`;
const MASKED = 'Écris à [[HM_EMAIL]]';
const VECTOR = [0.1, 0.2, 0.3];

const workDir = join(tmpdir(), `hm-egress-${randomUUID()}`);
const image = join(workDir, 'photo.jpg');
safeMkdirSync(workDir, { recursive: true });
safeWriteFileSync(image, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

const originalFetch = global.fetch;
const adaptersBefore = new Map(providerRouter.adapters);
const fetchMock = jest.fn<typeof fetch>();
const recorded: AuditedCall[] = [];

const useMode = (mode: EvaluationSettings['mode'], allowlist: string[] = []) => {
  const retention = { content_days: 30, metadata_days: 365 };
  jest.replaceProperty(config.app, 'evaluation', { mode, allowlist, retention });
};
const answerJson =
  (body: object, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const sentBodies = () => fetchMock.mock.calls.map(([, init]) => String(init?.body));
const summaries = () =>
  recorded.map(({ kind, family, status, redactions }) => ({ kind, family, status, redactions }));

beforeEach(() => {
  recorded.length = 0;
  global.fetch = fetchMock.mockReset();
  transcribe.mockReset();
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(console, level).mockImplementation(() => undefined);
  }
  jest.spyOn(auditTrail, 'record').mockImplementation((call) => {
    recorded.push(call);
  });
  useMode('enforce');
});

afterEach(() => {
  // Aucun envoi ne doit laisser de contenu dans l'audit, quel que soit le service.
  expect(JSON.stringify(recorded)).not.toContain(EMAIL);
  expect(recorded.every((call) => !call.maskedMessages && !call.maskedResponse)).toBe(true);
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

afterAll(() => {
  providerRouter.adapters = adaptersBefore;
  safeRemoveDirectorySync(workDir);
});

describe('auditEgress', () => {
  const target = { kind: 'embedding', family: 'fournisseur', model: 'modele' } as const;
  const echo = (text: string) => auditEgress(target, async (mask) => mask(text));

  it('en `off`, laisse le texte intact et n’audite rien', async () => {
    useMode('off');
    expect(await echo(TEXT)).toBe(TEXT);
    expect(recorded).toEqual([]);
  });

  it('en `observe`, envoie l’original et compte ce qui aurait été masqué', async () => {
    useMode('observe');
    expect(await runAsAgent('hive_main', () => echo(TEXT))).toBe(TEXT);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      ...target,
      context: { agent_id: 'hive_main' },
      status: 'success',
      redactions: { EMAIL: 1 },
    });
  });

  it('donne le même texte à deux phrases qui ne diffèrent que par la donnée', async () => {
    const [first, second] = await Promise.all([echo(TEXT), echo('Écris à moussa@example.org')]);
    expect(first).toBe(MASKED);
    expect(second).toBe(MASKED);
    expect(await echo('a@example.com puis b@example.com')).toBe('[[HM_EMAIL]] puis [[HM_EMAIL]]');
  });

  it('garde une valeur de la liste blanche', async () => {
    useMode('enforce', [EMAIL]);
    expect(await echo(TEXT)).toBe(TEXT);
  });

  it('compte une exception et un résultat absent comme des échecs', async () => {
    const failure = new Error(`refus pour ${EMAIL}`);
    await expect(auditEgress(target, () => Promise.reject(failure))).rejects.toBe(failure);
    await auditEgress(target, async () => null);
    await auditEgress(target, async () => undefined);
    expect(recorded.map(({ status }) => status)).toEqual(['failure', 'failure', 'failure']);
  });
});

describe('embeddings', () => {
  it('EmbeddingsService : une ligne par fournisseur essayé, texte masqué chez les deux', async () => {
    fetchMock
      .mockImplementationOnce(answerJson({}, 500))
      .mockImplementationOnce(answerJson({ data: [{ embedding: VECTOR }] }));
    const service = new EmbeddingsService({ geminiKey: 'g', openaiKey: 'o', dimensions: 3 });

    expect(await service.embed(TEXT)).toEqual(VECTOR);
    expect(sentBodies()).toHaveLength(2);
    for (const body of sentBodies()) expect(body).toContain(MASKED);
    expect(summaries()).toEqual([
      { kind: 'embedding', family: 'gemini', status: 'failure', redactions: { EMAIL: 1 } },
      { kind: 'embedding', family: 'openai', status: 'success', redactions: { EMAIL: 1 } },
    ]);
  });

  it('EmbeddingsService : sans clé, rien n’est envoyé ni audité', async () => {
    expect(await new EmbeddingsService({}).embed(TEXT)).toBeNull();
    expect(recorded).toEqual([]);
  });

  describe('ProviderRouter', () => {
    const embed = jest.fn<(text: string | string[]) => Promise<AdapterEmbedResult>>();
    const chat = async () => ({ content: '' });
    const fallback = { provider: 'secours', model: 'modele-secours' };

    beforeEach(() => {
      embed.mockReset().mockResolvedValue(VECTOR);
      jest.spyOn(providerRouter, 'getApiKey').mockReturnValue('cle');
      const primary = config.models.reglages_generaux.embeddings.primary.provider;
      providerRouter.adapters = new Map([
        [primary, { chat, embed }],
        [fallback.provider, { chat, embed }],
        ['sans-embed', { chat }],
      ]);
    });

    it('embed et embedFallback masquent, texte seul ou liste', async () => {
      await providerRouter.embed(TEXT);
      await providerRouter.embedFallback([TEXT, 'bonjour'], fallback);
      expect(embed.mock.calls.map(([text]) => text)).toEqual([MASKED, [MASKED, 'bonjour']]);
      expect(recorded).toHaveLength(2);
      expect(recorded[1]).toMatchObject({
        kind: 'embedding',
        family: 'secours',
        status: 'success',
      });
    });

    it('refuse un fournisseur sans embedding, sans ligne d’audit', async () => {
      const target = { provider: 'sans-embed', model: 'm' };
      await expect(providerRouter.embedFallback(TEXT, target)).rejects.toThrow('embed');
      expect(recorded).toEqual([]);
    });
  });

  it('MultimodalEmbeddingService : masque le texte et laisse le média intact', async () => {
    fetchMock.mockImplementation(answerJson({ embedding: { values: VECTOR } }));
    const service = new MultimodalEmbeddingService({ geminiKey: 'g', dbPath: workDir });
    await service.embedInterleaved([
      { type: 'text', data: TEXT },
      { type: 'image', data: image },
    ]);
    const { content } = JSON.parse(sentBodies()[0] ?? '{}') as { content: object };
    expect(content).toEqual({
      parts: [{ text: MASKED }, { inlineData: { mimeType: 'image/jpeg', data: '/9j/4A==' } }],
    });
    expect(summaries()).toEqual([
      { kind: 'embedding', family: 'gemini', status: 'success', redactions: { EMAIL: 1 } },
    ]);
  });
});

describe('médias, transcription et voix : métadonnées seules', () => {
  const summarize = async () => {
    const embeddings = new MultimodalEmbeddingService({ geminiKey: 'g', dbPath: workDir });
    const update = jest.spyOn(embeddings, 'updateEntrySummary').mockReturnValue(true);
    jest.spyOn(embeddings, 'save').mockImplementation(() => undefined);
    const indexer = new MediaIndexer(embeddings, 'g') as unknown as {
      _extractSummary: (fileId: string, filePath: string) => Promise<void>;
    };
    await indexer._extractSummary('fichier-1', image);
    return update;
  };

  it('MediaIndexer : audite la description d’une image', async () => {
    const text = `Carte de visite de ${EMAIL} `;
    fetchMock.mockImplementation(answerJson({ candidates: [{ content: { parts: [{ text }] } }] }));
    expect(await summarize()).toHaveBeenCalledWith('fichier-1', text.trim());
    expect(summaries()).toEqual([
      { kind: 'media', family: 'gemini', status: 'success', redactions: {} },
    ]);
  });

  it('MediaIndexer : un refus ou une réponse vide est un échec', async () => {
    fetchMock.mockImplementationOnce(answerJson({}, 429)).mockImplementationOnce(answerJson({}));
    expect(await summarize()).not.toHaveBeenCalled();
    expect(await summarize()).not.toHaveBeenCalled();
    expect(recorded.map(({ status }) => status)).toEqual(['failure', 'failure']);
  });

  it('GroqTranscriptionService : audite le succès et l’échec', async () => {
    const service = new GroqTranscriptionService('cle', { model: 'modele-stt' });
    transcribe.mockResolvedValueOnce({ text: TEXT }).mockRejectedValueOnce(new Error('panne'));
    expect(await service.transcribe(image)).toBe(TEXT);
    await expect(service.transcribe(image)).rejects.toThrow('panne');
    expect(summaries()).toEqual([
      { kind: 'transcription', family: 'groq', status: 'success', redactions: {} },
      { kind: 'transcription', family: 'groq', status: 'failure', redactions: {} },
    ]);
    expect(recorded[0]?.model).toBe('modele-stt');
  });

  it('MinimaxVoiceService : lit le vrai texte et audite chaque réponse', async () => {
    const service = new MinimaxVoiceService('cle', { model: 'modele-voix' });
    jest.spyOn(service, 'convertToOgg').mockResolvedValue('sortie.ogg');
    fetchMock
      .mockImplementationOnce(answerJson({ data: { audio: '00ff' } }))
      .mockImplementationOnce(answerJson({}, 500))
      .mockImplementationOnce(answerJson({ base_resp: { status_code: 1, status_msg: 'solde' } }))
      .mockImplementationOnce(answerJson({}));

    expect(await service.generateAudio(TEXT)).toMatch(/\.ogg$/);
    expect(sentBodies()[0]).toContain(EMAIL);
    await expect(service.generateAudio(TEXT)).rejects.toThrow('500');
    await expect(service.generateAudio(TEXT)).rejects.toThrow('solde');
    await expect(service.generateAudio(TEXT)).rejects.toThrow('pas de données audio');
    expect(recorded.map(({ kind, status }) => `${kind} ${status}`)).toEqual([
      'speech success',
      'speech failure',
      'speech failure',
      'speech failure',
    ]);
  });

  it('VoiceProvider : une ligne par voix essayée, sur chacun de ses quatre chemins', async () => {
    const provider = new VoiceProvider({
      tts_models: [
        { provider: 'minimax', model: 'm1', priority: 1 },
        { provider: 'gemini', model: 'g1', priority: 2 },
      ],
    });
    const synthesize = jest
      .fn<(text: string, options: object) => Promise<object>>()
      .mockResolvedValue({ audioBuffer: Buffer.alloc(1), format: 'wav' });
    const failing = jest.fn(() => Promise.reject(new Error('quota')));
    const isAvailable = () => true;
    Reflect.set(
      provider,
      'adapters',
      new Map([
        ['minimax', { isAvailable, synthesize: failing }],
        ['gemini', { isAvailable, synthesize }],
        ['gtts', { isAvailable, synthesize }],
      ]),
    );

    await provider.textToSpeech(TEXT);
    await provider.textToSpeechWithVoice(TEXT, 'Aoede', { model: 'g2' });
    await provider.textToSpeechGeminiFirst(TEXT, { model: 'g3' });
    await provider.textToSpeechGttsOnly(TEXT);
    expect(recorded.map(({ family, model, status }) => [family, model, status])).toEqual([
      ['minimax', 'm1', 'failure'],
      ['gemini', 'g1', 'success'],
      ['gemini', 'g2', 'success'],
      ['gemini', 'g3', 'success'],
      ['gtts', undefined, 'success'],
    ]);
    expect(synthesize).toHaveBeenLastCalledWith(TEXT, { language: 'fr' });
  });
});
