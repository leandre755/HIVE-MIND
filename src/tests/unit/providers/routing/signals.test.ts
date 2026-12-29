import { describe, expect, it } from '@jest/globals';
import { extractSignals } from '../../../../providers/layer1/routing/extractSignals.js';
import type {
  RoutingMessage,
  RoutingRequest,
  Signals,
} from '../../../../providers/layer1/routing/types.js';

const TOOL = { type: 'function', function: { name: 'lire_fichier' } };
const read = (messages: readonly RoutingMessage[], tools?: RoutingRequest['tools']): Signals =>
  extractSignals({
    messages,
    tools,
    policy: { budget_tier: 'unlimited', latency_tier: 'unlimited' },
  });
const ask = (content: string, tools?: RoutingRequest['tools']): Signals =>
  read([{ role: 'user', content }], tools);

describe('thème', () => {
  it.each([
    ['Salut, ça va ?', 'discussion'],
    ['Calcule 12 × 37', 'mathematiques'],
    ['combien font 3 + 4', 'mathematiques'],
    ['Corrige cette fonction TypeScript', 'coding'],
    ['pourquoi ça échoue ?\n```\nx = 1\n```', 'coding'],
    ['TypeError\n    at run (/app/index.js:12:5)', 'coding'],
    ['Traduis ce texte en anglais', 'traduction'],
    ['Quels sont les symptômes de la grippe ?', 'medecine_sante'],
    ['mmh', 'indetermine'],
    ['on se voit le 12/05 à 18h, dispo 24/7', 'indetermine'],
    ['les droits de douane à l’import explosent', 'indetermine'],
  ])('« %s » → %s', (text, theme) => {
    expect(ask(text).theme).toBe(theme);
  });

  it('départage une égalité en faveur de la rigueur', () => {
    expect(ask('Bonjour, une question sur python').theme).toBe('coding');
  });
});

describe('complexité', () => {
  it.each(['Salut, ça va ?', 'Quelle est la capitale du Cameroun ?', 'Calcule 12 × 37'])(
    '« %s » vaut 0',
    (text) => {
      expect(ask(text).complexity).toBe(0);
    },
  );

  it('monte avec le raisonnement, les contraintes et les étapes', () => {
    const signals = ask(
      'Compare ces deux architectures distribuées selon le coût, la latence, la fiabilité et ' +
        'la maintenabilité. Explique les compromis, puis propose une migration par étapes.',
    );
    expect(signals.complexity).toBeGreaterThanOrEqual(0.8);
    expect(signals.complexity).toBeLessThanOrEqual(1);
  });

  it('ne dépend pas de la longueur du texte', () => {
    expect(ask(`Voici un récit. ${'Le chat dort sur le tapis. '.repeat(200)}`).complexity).toBe(0);
  });

  it('compte les questions, pas le « ? » d’une adresse web', () => {
    expect(ask('Qui vient ? Quand ? Où ?').complexity_parts.tasks).toBeCloseTo(2 / 3);
    expect(ask('voir https://exemple.org/a?b=1 et https://exemple.org/c?d=2').complexity).toBe(0);
  });
});

describe('criticité', () => {
  it.each([
    ['Achète deux billets', false, 'high'],
    ['Supprime les bases de données', false, 'high'],
    ['Prépare la facture de mars', true, 'high'],
    ['Prépare la facture de mars', false, 'mid'],
    ['Envoie un message à Paul', false, 'mid'],
    ['Supprime cette phrase', false, 'mid'],
    ['Raconte une blague', true, 'low'],
  ])('« %s », outils : %s → %s', (text, withTools, level) => {
    expect(ask(text, withTools ? [TOOL] : undefined).criticality).toBe(level);
  });

  it('ignore le prompt système et les anciens messages', () => {
    const signals = read([
      { role: 'system', content: 'Ne supprime jamais la base de données de production.' },
      { role: 'user', content: 'Achète un billet' },
      { role: 'assistant', content: 'Effectué.' },
      { role: 'user', content: 'Merci !' },
      { role: 'tool', content: 'delete database' },
    ]);
    expect(signals).toMatchObject({ criticality: 'low', theme: 'discussion' });
  });

  it('lit la consigne placée à la fin d’un très long message', () => {
    expect(ask(`${'bla '.repeat(5_000)} supprime la base de données`).criticality).toBe('high');
  });
});

describe('horizon long', () => {
  it.each([
    ['Mène une recherche approfondie', true, 'required'],
    ['Mène une recherche approfondie', false, 'indicated'],
    ['Lance les tests, débugue et commit', true, 'required'],
    ['Fais une recherche', true, 'none'],
  ])('« %s », outils : %s → %s', (text, withTools, need) => {
    expect(ask(text, withTools ? [TOOL] : []).longtask).toBe(need);
  });
});

describe('taille et modalités', () => {
  const sized = (part: Record<string, unknown>): Pick<Signals, 'context_tokens' | 'modalities'> =>
    read([{ role: 'user', content: [part] }]);
  const BASE64 = 'A'.repeat(400_000);

  it.each([
    [
      'image_url',
      { type: 'image_url', image_url: { url: `data:image/png;base64,${BASE64}` } },
      'image',
      1_500,
    ],
    [
      'bloc Anthropic',
      { type: 'image', source: { media_type: 'image/png', data: BASE64 } },
      'image',
      1_500,
    ],
    ['bloc Gemini', { inline_data: { mime_type: 'video/mp4', data: BASE64 } }, 'video', 60_000],
    ['pièce inlineData', { inlineData: { mimeType: 'audio/ogg', data: BASE64 } }, 'audio', 4_000],
    [
      'input_audio',
      { type: 'input_audio', input_audio: { data: BASE64, format: 'wav' } },
      'audio',
      4_000,
    ],
    [
      'pdf en image_url',
      { type: 'image_url', image_url: { url: `data:application/pdf;base64,${BASE64}` } },
      'pdf',
      20_000,
    ],
    ['fichier', { type: 'file', file: { file_id: 'x' } }, 'pdf', 20_000],
  ])('%s : un forfait, jamais la longueur du base64', (_case, part, modality, tokens) => {
    expect(sized(part)).toMatchObject({ context_tokens: tokens, modalities: ['text', modality] });
  });

  it('mesure tout le payload, un jeton pour quatre caractères', () => {
    const messages = [
      { role: 'system', content: 'a'.repeat(4_000) },
      { role: 'assistant', content: null, tool_calls: ['b'.repeat(3_996)] },
      { role: 'user', content: 'c'.repeat(4_000) },
    ];
    expect(read(messages).context_tokens).toBe(3_000);
    expect(read(messages, ['d'.repeat(3_996)]).context_tokens).toBe(4_000);
  });

  it('compte une partie de forme inconnue au lieu de l’ignorer', () => {
    const { context_tokens, modalities } = sized({ type: 'autre', valeur: 'e'.repeat(4_000) });
    expect(context_tokens).toBeGreaterThan(1_000);
    expect(modalities).toEqual(['text']);
  });

  it('accepte une requête sans message utilisateur', () => {
    expect(read([])).toMatchObject({ theme: 'indetermine', complexity: 0, context_tokens: 0 });
  });
});
