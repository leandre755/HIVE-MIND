import { describe, expect, it } from '@jest/globals';
import {
  buildExecutionPlan,
  fitPlanToModel,
  toGenerationParams,
} from '../../../../providers/layer1/routing/executionBuilder.js';
import { extractSignals } from '../../../../providers/layer1/routing/extractSignals.js';
import { buildProfile } from '../../../../providers/layer1/routing/profileBuilder.js';
import type {
  CallerPolicy,
  CatalogueModel,
  ExecutionPlan,
  RequirementProfile,
  Signals,
} from '../../../../providers/layer1/routing/types.js';

const FREE: CallerPolicy = { budget_tier: 'unlimited', latency_tier: 'unlimited' };
const COMPLEX =
  'Compare ces deux architectures distribuées en python selon le coût, la latence, la fiabilité ' +
  'et la maintenabilité. Explique les compromis, puis propose une migration par étapes.';

const plan = (
  content: string,
  { policy = FREE, tools = [] }: { policy?: CallerPolicy; tools?: unknown[] } = {},
): { profile: RequirementProfile; execution: ExecutionPlan } => {
  const signals = extractSignals({ messages: [{ role: 'user', content }], tools, policy });
  return { profile: buildProfile(signals, policy), execution: buildExecutionPlan(signals, policy) };
};

const signalsWith = (changes: Partial<Signals>): Signals => ({
  ...extractSignals({ messages: [], policy: FREE }),
  ...changes,
});

const modelWith = (max_output_tokens: number): CatalogueModel => ({
  id: 'm',
  usages: ['chat'],
  intelligence: 0.5,
  deep_reasoning: true,
  context_window: 100_000,
  max_output_tokens,
  modalities: ['text'],
  latency_tier: 'medium',
  cost_tier: 'low',
  instruction_following: 'mid',
});

describe('cas de validation de la spécification', () => {
  it('cas 3 : une discussion courte reste courte et sans réflexion', () => {
    const { profile, execution } = plan('Salut, ça va ?');
    expect(execution).toEqual({ max_tokens: 500, temperature: 0.7, thinking_level: 'off' });
    expect(profile).toMatchObject({ usages: ['chat'], intelligence_target: 0.2 });
  });

  it('cas 4 : un calcul simple ne demande pas de raisonnement profond', () => {
    const { profile, execution } = plan('Calcule 12 × 37');
    expect(profile).toMatchObject({ deep_reasoning: false, intelligence_target: 0.5 });
    expect(execution).toMatchObject({ temperature: 0.2, thinking_level: 'off' });
  });

  it('cas 5 : une tâche critique impose température 0 et suivi élevé', () => {
    const { profile, execution } = plan('Supprime la table des utilisateurs', { tools: [{}] });
    expect(profile.instruction_following_min).toBe('high');
    expect(execution.temperature).toBe(0);
  });

  it('cas 6 : un délai strict coupe la réflexion, pas l’exigence', () => {
    const relaxed = plan(COMPLEX);
    const strict = plan(COMPLEX, { policy: { ...FREE, latency_tier: 'fast' } });
    expect(relaxed.execution).toMatchObject({ thinking_level: 'high', max_tokens: 20_480 });
    expect(strict.execution).toMatchObject({ thinking_level: 'off', max_tokens: 4_096 });
    expect(strict.profile).toMatchObject({
      deep_reasoning: true,
      intelligence_target: relaxed.profile.intelligence_target,
    });
  });
});

describe('buildProfile', () => {
  it('ajoute une marge de contexte aux tâches longues', () => {
    const base = { context_tokens: 1_000 };
    expect(buildProfile(signalsWith(base), FREE).context_demand_min).toBe(1_000);
    expect(buildProfile(signalsWith({ ...base, longtask: 'required' }), FREE)).toMatchObject({
      context_demand_min: 21_000,
      usages: ['longtask'],
    });
  });

  it('un thème inconnu ne demande aucun usage', () => {
    expect(buildProfile(signalsWith({}), FREE).usages).toEqual([]);
  });
});

describe('buildExecutionPlan', () => {
  it.each([
    [0.29, 'off'],
    [0.3, 'low'],
    [0.5, 'mid'],
    [0.8, 'high'],
  ])('complexité %d en délibération → réflexion %s', (complexity, level) => {
    const signals = signalsWith({ theme: 'coding', complexity });
    expect(buildExecutionPlan(signals, FREE).thinking_level).toBe(level);
  });

  it('pas de réflexion hors délibération ou à budget très bas', () => {
    const talk = signalsWith({ theme: 'discussion', complexity: 1 });
    const code = signalsWith({ theme: 'coding', complexity: 1 });
    expect(buildExecutionPlan(talk, FREE).thinking_level).toBe('off');
    expect(buildExecutionPlan(code, { ...FREE, budget_tier: 'very_low' }).thinking_level).toBe(
      'off',
    );
  });

  it('chauffe pour la création, réserve plus de sortie pour une tâche longue', () => {
    const creative = signalsWith({ theme: 'redaction_creative' });
    expect(buildExecutionPlan(creative, FREE).temperature).toBeCloseTo(0.9);
    expect(buildExecutionPlan(signalsWith({ longtask: 'indicated' }), FREE).max_tokens).toBe(8_192);
  });
});

describe('fitPlanToModel', () => {
  const HIGH: ExecutionPlan = { max_tokens: 20_480, temperature: 0.2, thinking_level: 'high' };

  it('ne change rien quand le plafond suffit', () => {
    expect(fitPlanToModel(HIGH, modelWith(20_480))).toEqual(HIGH);
  });

  it.each([
    [16_384, 'mid', 8_192],
    [8_192, 'mid', 8_192],
    [4_096, 'low', 4_096],
    [1_000, 'off', 1_000],
  ])('plafond %i → réflexion %s, %i jetons', (cap, thinking_level, max_tokens) => {
    expect(fitPlanToModel(HIGH, modelWith(cap))).toMatchObject({ thinking_level, max_tokens });
  });

  it('n’augmente jamais la réflexion prévue', () => {
    const off: ExecutionPlan = { max_tokens: 8_192, temperature: 0.7, thinking_level: 'off' };
    expect(fitPlanToModel(off, modelWith(8_000)).thinking_level).toBe('off');
  });
});

describe('toGenerationParams', () => {
  const MID: ExecutionPlan = { max_tokens: 8_192, temperature: 0.2, thinking_level: 'mid' };
  const effort = { mode: 'effort', effort: 'medium' };

  it('transmet température et réflexion quand le modèle accepte les deux', () => {
    expect(toGenerationParams(MID, { thinking: 'gemini-budget' })).toEqual({
      maxTokens: 8_192,
      temperature: 0.2,
      thinking: effort,
    });
  });

  it('Anthropic : retire la température, sauf pour une requête critique', () => {
    const anthropic = { thinking: 'anthropic-budget' } as const;
    expect(toGenerationParams(MID, anthropic)).toEqual({ maxTokens: 8_192, thinking: effort });
    expect(toGenerationParams({ ...MID, temperature: 0 }, anthropic)).toEqual({
      maxTokens: 8_192,
      temperature: 0,
      thinking: { mode: 'off' },
    });
  });

  it('demande explicitement l’arrêt de la réflexion', () => {
    const params = toGenerationParams({ ...MID, thinking_level: 'off' }, { thinking: 'none' });
    expect(params.thinking).toEqual({ mode: 'off' });
  });
});
