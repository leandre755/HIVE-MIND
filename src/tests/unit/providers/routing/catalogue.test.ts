import { describe, expect, it } from '@jest/globals';
import { ModelsConfigSchema } from '../../../../config/config.schema.js';
import {
  buildCatalogue,
  deriveCostTier,
  type CatalogueBuild,
} from '../../../../providers/layer1/routing/modelCatalogue.js';
import { safeReadFileSync } from '../../../../utils/safeFs.js';

const BLOCK = {
  usages: ['chat', 'coding'],
  intelligence_index: 40,
  deep_reasoning: false,
  context_window: 131_072,
  max_output_tokens: 8_192,
  modalities: ['text'],
  latency_tier: 'fast',
  instruction_following: 'mid',
  source: 'https://exemple.org/fiche-du-modele',
  verified_at: '2026-12-29',
};
const PRICE = { input: 0.1, output: 0.4 };

const entry = (id: string, changes: Record<string, unknown> = {}): unknown => ({
  id,
  description: 'modèle fictif',
  routing: { ...BLOCK, ...changes },
});

const build = (models: unknown[], prices: [string, unknown][] = [['m', PRICE]]): CatalogueBuild =>
  buildCatalogue({
    models,
    prices: new Map(prices),
    intelligence_reference: 80,
    today: new Date('2026-12-29T12:00:00Z'),
  });

describe('buildCatalogue', () => {
  it('traduit une entrée complète, sans la source ni la date de relevé', () => {
    const { usages, deep_reasoning, context_window, max_output_tokens } = BLOCK;
    const { modalities, latency_tier, instruction_following } = BLOCK;
    expect(build([entry('m')])).toEqual({
      models: [
        {
          id: 'm',
          usages,
          intelligence: 0.5,
          deep_reasoning,
          context_window,
          max_output_tokens,
          modalities,
          latency_tier,
          cost_tier: 'very_low',
          instruction_following,
        },
      ],
      rejected: [],
      outdated: [],
    });
  });

  it('plafonne à 1 un modèle meilleur que la référence', () => {
    expect(build([entry('m', { intelligence_index: 95 })]).models[0].intelligence).toBe(1);
  });

  it('ignore sans le signaler un modèle sans bloc routing', () => {
    const silent = { models: [], rejected: [], outdated: [] };
    expect(build([{ id: 'm' }, { sans: 'id' }, null, 'texte'])).toEqual(silent);
  });

  it.each([
    ['propriété manquante', { context_window: undefined }, /context_window/],
    ['propriété inconnue', { contextWindow: 1 }, /contextWindow/],
    ['usage inconnu', { usages: ['musique'] }, /usages/],
    ['aucun usage', { usages: [] }, /usages/],
    ['fenêtre nulle', { context_window: 0 }, /context_window/],
    ['source qui n’est pas une adresse', { source: 'vu sur le web' }, /source/],
    ['date impossible', { verified_at: '2026-02-30' }, /verified_at/],
  ])('écarte un modèle au bloc invalide : %s', (_case, changes, reason) => {
    const { models, rejected } = build([entry('m', changes)]);
    expect(models).toEqual([]);
    expect(rejected).toEqual([{ id: 'm', reason: expect.stringMatching(reason) }]);
  });

  it.each([
    ['absent', []],
    ['incomplet', [['m', { input: 1 }]]],
    ['négatif', [['m', { input: -1, output: 1 }]]],
  ] as [string, [string, unknown][]][])('écarte un modèle au prix %s', (_case, prices) => {
    const { models, rejected } = build([entry('m')], prices);
    expect(models).toEqual([]);
    expect(rejected).toEqual([{ id: 'm', reason: expect.stringContaining('pricing.json') }]);
  });

  it('écarte un identifiant déclaré deux fois, sans en choisir un au hasard', () => {
    const { models, rejected } = build(
      [entry('m'), entry('n'), entry('m', { context_window: 8_000 })],
      [
        ['m', PRICE],
        ['n', PRICE],
      ],
    );
    expect(models.map(({ id }) => id)).toEqual(['n']);
    expect(rejected).toEqual([{ id: 'm', reason: expect.stringContaining('plusieurs familles') }]);
  });

  it('accepte un identifiant présent dans deux familles avec un seul bloc', () => {
    expect(build([{ id: 'm' }, entry('m')]).models).toHaveLength(1);
  });

  it('signale les données de plus de 180 jours et garde le modèle', () => {
    const { models, outdated } = build(
      [entry('m', { verified_at: '2026-07-02' }), entry('n', { verified_at: '2026-07-01' })],
      [
        ['m', PRICE],
        ['n', PRICE],
      ],
    );
    expect(models).toHaveLength(2);
    expect(outdated).toEqual([{ id: 'n', reason: 'données relevées le 2026-07-01' }]);
  });
});

describe('deriveCostTier', () => {
  it.each([
    [{ input: 0, output: 0 }, 'very_low'],
    [{ input: 0.2, output: 0.2 }, 'low'],
    [{ input: 1, output: 1 }, 'medium'],
    [{ input: 5, output: 5 }, 'high'],
    [{ input: 0, output: 4 }, 'medium'],
  ])('%j donne %s', (price, tier) => {
    expect(deriveCostTier(price)).toBe(tier);
  });
});

describe('auto_router dans models_config.json', () => {
  const parse = (autoRouter?: unknown): unknown => {
    const config = JSON.parse(safeReadFileSync('src/config/models_config.json')) as {
      reglages_generaux: Record<string, unknown>;
    };
    config.reglages_generaux.auto_router = autoRouter;
    return ModelsConfigSchema.parse(config).reglages_generaux.auto_router;
  };

  it('est conservé par le schéma, et facultatif', () => {
    const settings = { mode: 'shadow', intelligence_reference: 80 };
    expect(parse(settings)).toEqual(settings);
    expect(parse()).toBeUndefined();
  });

  it.each([
    { mode: 'auto', intelligence_reference: 80 },
    { mode: 'on', intelligence_reference: 0 },
    { mode: 'on' },
  ])('refuse %j', (settings) => {
    expect(() => parse(settings)).toThrow();
  });
});
