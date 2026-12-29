import { fitPlanToModel } from './executionBuilder.js';
import {
  COST_TIERS,
  LATENCY_TIERS,
  LEVELS,
  type CatalogueModel,
  type EliminatedModel,
  type ExecutionPlan,
  type KnockoutReason,
  type ModelAvailability,
  type RankedModel,
  type Relaxation,
  type RequirementProfile,
} from './types.js';

export interface MatchingWeights {
  intelligence: number;
  deep_reasoning_bonus: number;
  uncovered_usage: number;
  cost_headroom_bonus: number;
}

/** Valeurs de départ, à calibrer en mode shadow (§8). */
export const DEFAULT_WEIGHTS: Readonly<MatchingWeights> = {
  intelligence: 100,
  deep_reasoning_bonus: 80,
  uncovered_usage: 20,
  cost_headroom_bonus: 5,
};

const UNKNOWN_AVAILABILITY: ModelAvailability = {
  healthy: true,
  quota_margin: 0,
  latency_p50_ms: null,
};

export function knockoutReasons(
  profile: RequirementProfile,
  execution: ExecutionPlan,
  model: CatalogueModel,
  relaxation: Relaxation,
): KnockoutReason[] {
  const reasons: KnockoutReason[] = [];
  const reservedOutput = fitPlanToModel(execution, model).max_tokens;
  if (model.context_window < profile.context_demand_min + reservedOutput) {
    reasons.push('context');
  }
  if (!profile.required_modalities.every((modality) => model.modalities.includes(modality))) {
    reasons.push('modality');
  }
  const mayLowerInstruction =
    relaxation.instruction_following && profile.instruction_following_min === 'high';
  const minimum = mayLowerInstruction ? 'mid' : profile.instruction_following_min;
  if (LEVELS.indexOf(model.instruction_following) < LEVELS.indexOf(minimum)) {
    reasons.push('instruction_following');
  }
  const needsLongtask = profile.longtask === 'required' && !relaxation.longtask;
  if (needsLongtask && !model.usages.includes('longtask')) reasons.push('longtask');
  return reasons;
}

export function rankModel(
  profile: RequirementProfile,
  model: CatalogueModel,
  weights: MatchingWeights,
): RankedModel {
  const { budget_tier: budget, latency_tier: latency } = profile.policy;
  const latencyGap =
    latency === 'unlimited'
      ? 0
      : LATENCY_TIERS.indexOf(model.latency_tier) - LATENCY_TIERS.indexOf(latency);
  const costGap =
    budget === 'unlimited' ? 0 : COST_TIERS.indexOf(model.cost_tier) - COST_TIERS.indexOf(budget);
  const uncovered = profile.usages.filter((usage) => !model.usages.includes(usage)).length;
  const earnsDeepReasoning = profile.deep_reasoning && model.deep_reasoning;
  const penalty =
    weights.intelligence * Math.abs(profile.intelligence_target - model.intelligence) +
    weights.uncovered_usage * uncovered -
    (earnsDeepReasoning ? weights.deep_reasoning_bonus : 0) -
    weights.cost_headroom_bonus * Math.max(0, -costGap);
  return {
    id: model.id,
    latency_overshoot: Math.max(0, latencyGap),
    cost_overshoot: Math.max(0, costGap),
    adequacy_penalty: Math.round(penalty),
  };
}

function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Ordre lexicographique : latence, budget, adéquation, puis départage opérationnel. */
function compareRanked(
  a: RankedModel,
  b: RankedModel,
  availability: ReadonlyMap<string, ModelAvailability>,
): number {
  const stateA = availability.get(a.id) ?? UNKNOWN_AVAILABILITY;
  const stateB = availability.get(b.id) ?? UNKNOWN_AVAILABILITY;
  const latencyA = stateA.latency_p50_ms ?? Number.MAX_SAFE_INTEGER;
  const latencyB = stateB.latency_p50_ms ?? Number.MAX_SAFE_INTEGER;
  return (
    a.latency_overshoot - b.latency_overshoot ||
    a.cost_overshoot - b.cost_overshoot ||
    a.adequacy_penalty - b.adequacy_penalty ||
    Number(stateB.healthy) - Number(stateA.healthy) ||
    stateB.quota_margin - stateA.quota_margin ||
    latencyA - latencyB ||
    compareIds(a.id, b.id)
  );
}

export interface MatchResult {
  ranking: RankedModel[];
  eliminated: EliminatedModel[];
}

export function matchCatalogue(input: {
  profile: RequirementProfile;
  execution: ExecutionPlan;
  catalogue: readonly CatalogueModel[];
  availability: ReadonlyMap<string, ModelAvailability>;
  relaxation: Relaxation;
  weights: MatchingWeights;
}): MatchResult {
  const ranking: RankedModel[] = [];
  const eliminated: EliminatedModel[] = [];
  for (const model of input.catalogue) {
    const reasons = knockoutReasons(input.profile, input.execution, model, input.relaxation);
    if (reasons.length > 0) eliminated.push({ id: model.id, reasons });
    else ranking.push(rankModel(input.profile, model, input.weights));
  }
  ranking.sort((a, b) => compareRanked(a, b, input.availability));
  return { ranking, eliminated };
}
