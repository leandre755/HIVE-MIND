import { describe, expect, it } from '@jest/globals';
import {
  MAX_ROUTED_CANDIDATES,
  NoCapableModelError,
  routeRequest,
  type AutoRouterContext,
} from '../../../../providers/layer1/routing/AutoRouter.js';
import {
  COST_TIERS,
  LATENCY_TIERS,
  LEVELS,
  type CallerPolicy,
  type CatalogueModel,
  type ModelAvailability,
  type RoutingDecision,
  type RoutingMessage,
} from '../../../../providers/layer1/routing/types.js';

const FREE: CallerPolicy = { budget_tier: 'unlimited', latency_tier: 'unlimited' };
const CRITICAL = 'Supprime la base de données de production';
const LONG = 'Mène une recherche approfondie';

const model = (id: string, changes: Partial<CatalogueModel> = {}): CatalogueModel => ({
  id,
  usages: ['chat', 'coding', 'longtask'],
  intelligence: 0.5,
  deep_reasoning: false,
  context_window: 200_000,
  max_output_tokens: 32_000,
  modalities: ['text'],
  latency_tier: 'medium',
  cost_tier: 'medium',
  instruction_following: 'high',
  ...changes,
});

interface Options {
  policy?: CallerPolicy;
  tools?: unknown[];
  availability?: [string, ModelAvailability][];
  recipe?: string[];
}

const route = (
  content: RoutingMessage['content'],
  catalogue: CatalogueModel[],
  { policy = FREE, tools, availability = [], recipe = [] }: Options = {},
): RoutingDecision => {
  const context: AutoRouterContext = {
    catalogue,
    availability: new Map(availability),
    escalation_model_ids: recipe,
  };
  return routeRequest({ messages: [{ role: 'user', content }], tools, policy }, context);
};

describe('élimination', () => {
  it('cas 1 : écarte une fenêtre trop petite, sortie comprise', () => {
    const tokens = 100_000;
    const decision = route('a'.repeat(tokens * 4), [
      model('juste', { context_window: tokens + 4_096 }),
      model('trop-petit', { context_window: tokens + 4_095 }),
    ]);
    expect(decision.candidate_ids).toEqual(['juste']);
    expect(decision.eliminated).toEqual([{ id: 'trop-petit', reasons: ['context'] }]);
  });

  it('cas 2 : écarte un modèle qui ne lit pas la vidéo', () => {
    const video = [{ type: 'video_url', video_url: { url: 'data:video/mp4;base64,AAAA' } }];
    const decision = route(video, [
      model('texte'),
      model('video', { modalities: ['text', 'video'] }),
    ]);
    expect(decision.candidate_ids).toEqual(['video']);
    expect(decision.eliminated).toEqual([{ id: 'texte', reasons: ['modality'] }]);
  });

  it('cas 5 : une requête critique exige un suivi d’instructions élevé', () => {
    const decision = route(CRITICAL, [
      model('moyen', { instruction_following: 'mid', intelligence: 0.2 }),
      model('fiable', { intelligence: 1 }),
    ]);
    expect(decision).toMatchObject({ outcome: 'nominal', candidate_ids: ['fiable'] });
    expect(decision.execution.temperature).toBe(0);
  });
});

describe('classement', () => {
  it('cas 6 : la latence passe avant le budget, le budget avant l’adéquation', () => {
    const policy: CallerPolicy = { budget_tier: 'low', latency_tier: 'fast' };
    const decision = route(
      'Salut',
      [
        model('ideal-lent', { latency_tier: 'slow', cost_tier: 'low', intelligence: 0.2 }),
        model('rapide-cher', { latency_tier: 'fast', cost_tier: 'high', intelligence: 0.2 }),
        model('rapide-abordable', { latency_tier: 'fast', cost_tier: 'low', intelligence: 1 }),
      ],
      { policy },
    );
    expect(decision.candidate_ids).toEqual(['rapide-abordable', 'rapide-cher', 'ideal-lent']);
  });

  it('cas 7 : sans raisonnement profond, un modèle reste éligible mais sans bonus', () => {
    const complex =
      'Compare ces architectures distribuées en python selon le coût, la latence, la fiabilité ' +
      'et la maintenabilité. Explique les compromis, puis propose une migration par étapes.';
    const decision = route(complex, [
      model('brillant', { intelligence: 0.9 }),
      model('profond', { intelligence: 0.6, deep_reasoning: true }),
    ]);
    expect(decision.profile.deep_reasoning).toBe(true);
    expect(decision.candidate_ids).toEqual(['profond', 'brillant']);
  });

  it('un usage non couvert pénalise sans éliminer', () => {
    const decision = route('Salut', [model('code', { usages: ['coding'] }), model('causeur')]);
    expect(decision.candidate_ids).toEqual(['causeur', 'code']);
  });

  it('départage par santé, quota, latence mesurée, puis identifiant', () => {
    const state = (changes: Partial<ModelAvailability>): ModelAvailability => ({
      healthy: true,
      quota_margin: 0.5,
      latency_p50_ms: 900,
      ...changes,
    });
    const names = ['malade', 'jamais-mesure', 'b', 'a', 'rapide', 'quota'];
    const decision = route(
      'Salut',
      names.map((id) => model(id)),
      {
        availability: [
          ['malade', state({ healthy: false, quota_margin: 1 })],
          ['jamais-mesure', state({ latency_p50_ms: null })],
          ['b', state({})],
          ['a', state({})],
          ['rapide', state({ latency_p50_ms: 100 })],
          ['quota', state({ quota_margin: 0.9 })],
        ],
      },
    );
    expect(decision.ranking.map(({ id }) => id)).toEqual([
      'quota',
      'rapide',
      'a',
      'b',
      'jamais-mesure',
      'malade',
    ]);
    expect(decision.candidate_ids).toHaveLength(MAX_ROUTED_CANDIDATES);
  });
});

describe('paliers', () => {
  const weak = model('faible', { instruction_following: 'mid' });
  const short = model('court', { usages: ['chat'] });
  const withTools = { tools: [{ name: 'recherche' }] };

  it('1 : accepte un suivi moyen, à température 0', () => {
    const decision = route(CRITICAL, [weak]);
    expect(decision).toMatchObject({
      outcome: 'relaxed',
      relaxation: { instruction_following: true, longtask: false },
      candidate_ids: ['faible'],
      execution: { temperature: 0 },
    });
  });

  it('2 : accepte un modèle sans aptitude aux tâches longues', () => {
    expect(route(LONG, [short], withTools)).toMatchObject({
      outcome: 'relaxed',
      relaxation: { instruction_following: false, longtask: true },
      candidate_ids: ['court'],
    });
  });

  it('3 : relâche les deux', () => {
    const both = model('minimal', { usages: ['chat'], instruction_following: 'mid' });
    expect(route(`${LONG} puis achète le billet`, [both], withTools)).toMatchObject({
      relaxation: { instruction_following: true, longtask: true },
      candidate_ids: ['minimal'],
    });
  });

  it('4 : suit la recette de l’appelant, sauf modèle inconnu ou trop petit', () => {
    const catalogue = [
      model('recette', { instruction_following: 'low' }),
      model('trop-petit', { instruction_following: 'low', context_window: 10 }),
    ];
    const recipe = ['inconnu', 'trop-petit', 'recette'];
    expect(route('Envoie un message à Paul', catalogue, { recipe })).toMatchObject({
      outcome: 'recipe_escalation',
      candidate_ids: ['recette'],
    });
  });

  it('5 : échoue en nommant la raison, sans recette pour une requête critique', () => {
    const low = model('bas', { instruction_following: 'low' });
    expect(() => route(CRITICAL, [low], { recipe: ['bas'] })).toThrow(NoCapableModelError);
    expect(() => route(CRITICAL, [low])).toThrow(/bas \(instruction_following\)/);
    expect(() => route('Salut', [])).toThrow(/catalogue vide/);
  });
});

/** Suite reproductible : un échec doit pouvoir être rejoué. */
function* pseudoRandom(seed: number): Generator<number, never> {
  let state = seed;
  for (;;) {
    state = (state * 48_271) % 2_147_483_647;
    yield state / 2_147_483_647;
  }
}

describe('catalogues aléatoires', () => {
  const CATALOGUES = 500;
  const numbers = pseudoRandom(20_261_229);
  const random = (): number => numbers.next().value;
  const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)];

  const randomModel = (id: string): CatalogueModel =>
    model(id, {
      usages: pick([['chat'], ['coding'], ['chat', 'longtask']]),
      intelligence: random(),
      deep_reasoning: random() < 0.3,
      context_window: pick([4_000, 9_000, 100_000]),
      latency_tier: pick(LATENCY_TIERS),
      cost_tier: pick(COST_TIERS),
      instruction_following: pick(LEVELS),
    });

  it('l’ordre du catalogue ne change rien et aucune limite physique n’est violée', () => {
    for (let round = 0; round < CATALOGUES; round += 1) {
      const catalogue = Array.from({ length: 6 }, (_, index) => randomModel(`m${index}`));
      const biggest = { ...catalogue[0], id: 'sur', context_window: 100_000 };
      const all = [...catalogue, { ...biggest, instruction_following: 'high' as const }];
      const policy: CallerPolicy = {
        budget_tier: pick([...COST_TIERS, 'unlimited' as const]),
        latency_tier: pick([...LATENCY_TIERS, 'unlimited' as const]),
      };
      const text = pick(['Salut', CRITICAL, 'b '.repeat(10_000), LONG]);

      const decision = route(text, all, { policy });
      const needed = decision.profile.context_demand_min;
      const windows = new Map(all.map((item) => [item.id, item.context_window]));

      expect(route(text, [...all].reverse(), { policy }).ranking).toEqual(decision.ranking);
      expect(decision.ranking.every(({ id }) => (windows.get(id) ?? 0) > needed)).toBe(true);
      const latencies = decision.ranking.map((item) => item.latency_overshoot);
      expect(latencies).toEqual([...latencies].sort((a, b) => a - b));
    }
  });
});
