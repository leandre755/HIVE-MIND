import { buildExecutionPlan } from './executionBuilder.js';
import { extractSignals } from './extractSignals.js';
import {
  DEFAULT_WEIGHTS,
  knockoutReasons,
  matchCatalogue,
  type MatchingWeights,
  type MatchResult,
} from './matcher.js';
import { buildProfile } from './profileBuilder.js';
import type {
  CatalogueModel,
  ExecutionPlan,
  ModelAvailability,
  Relaxation,
  RequirementProfile,
  RoutingDecision,
  RoutingRequest,
} from './types.js';

/** Aligné sur MAX_ATTEMPTS de SmartLayer. */
export const MAX_ROUTED_CANDIDATES = 4;

const NO_RELAXATION: Relaxation = { instruction_following: false, longtask: false };

/** Du plus sûr au plus dégradé ; contexte et modalités n'y figurent jamais. */
const RELAXATION_LADDER: readonly Relaxation[] = [
  NO_RELAXATION,
  { instruction_following: true, longtask: false },
  { instruction_following: false, longtask: true },
  { instruction_following: true, longtask: true },
];

export class NoCapableModelError extends Error {
  constructor(public readonly eliminated: MatchResult['eliminated']) {
    const details = eliminated.map(({ id, reasons }) => `${id} (${reasons.join(', ')})`);
    super(`Aucun modèle capable : ${details.join(' ; ') || 'catalogue vide'}`);
    this.name = 'NoCapableModelError';
  }
}

export interface AutoRouterContext {
  catalogue: readonly CatalogueModel[];
  availability: ReadonlyMap<string, ModelAvailability>;
  /** Chaîne de la recette de service de l'appelant ; dernier recours hors requêtes critiques. */
  escalation_model_ids: readonly string[];
  weights?: MatchingWeights;
}

function escalateToRecipe(
  profile: RequirementProfile,
  execution: ExecutionPlan,
  context: AutoRouterContext,
): string[] {
  if (profile.instruction_following_min === 'high') return [];
  return context.escalation_model_ids.filter((id) => {
    const model = context.catalogue.find((item) => item.id === id);
    if (!model) return false;
    const reasons = knockoutReasons(profile, execution, model, NO_RELAXATION);
    return !reasons.includes('context') && !reasons.includes('modality');
  });
}

export function routeRequest(request: RoutingRequest, context: AutoRouterContext): RoutingDecision {
  const signals = extractSignals(request);
  const profile = buildProfile(signals, request.policy);
  const execution = buildExecutionPlan(signals, request.policy);
  const weights = context.weights ?? DEFAULT_WEIGHTS;
  const { catalogue, availability } = context;

  let nominalEliminations: MatchResult['eliminated'] = [];
  for (const relaxation of RELAXATION_LADDER) {
    const match = matchCatalogue({
      profile,
      execution,
      catalogue,
      availability,
      relaxation,
      weights,
    });
    const isNominal = relaxation === NO_RELAXATION;
    if (isNominal) nominalEliminations = match.eliminated;
    if (match.ranking.length === 0) continue;
    return {
      outcome: isNominal ? 'nominal' : 'relaxed',
      relaxation,
      candidate_ids: match.ranking.slice(0, MAX_ROUTED_CANDIDATES).map((item) => item.id),
      ranking: match.ranking,
      eliminated: match.eliminated,
      signals,
      profile,
      execution,
    };
  }

  const escalated = escalateToRecipe(profile, execution, context);
  if (escalated.length === 0) throw new NoCapableModelError(nominalEliminations);
  return {
    outcome: 'recipe_escalation',
    relaxation: { instruction_following: true, longtask: true },
    candidate_ids: escalated.slice(0, MAX_ROUTED_CANDIDATES),
    ranking: [],
    eliminated: nominalEliminations,
    signals,
    profile,
    execution,
  };
}
