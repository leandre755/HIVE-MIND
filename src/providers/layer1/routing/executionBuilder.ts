import type {
  GenerationParams,
  ModelCapabilities,
  ThinkingParams,
} from '../../GenerationParams.js';
import { DELIBERATION_THEMES } from './lexicon.js';
import type {
  CallerPolicy,
  CatalogueModel,
  ExecutionPlan,
  Signals,
  ThinkingLevel,
} from './types.js';

const DEFAULT_OUTPUT_TOKENS = 4_096;
const SMALL_TALK_OUTPUT_TOKENS = 500;
const LONGTASK_OUTPUT_TOKENS = 8_192;

/** Du plus fort au plus faible. Ces jetons sont décomptés du même plafond que la réponse. */
const THINKING_RESERVES: ReadonlyMap<ThinkingLevel, number> = new Map<ThinkingLevel, number>([
  ['high', 16_384],
  ['mid', 4_096],
  ['low', 1_024],
  ['off', 0],
]);

const THINKING_PARAMS: ReadonlyMap<ThinkingLevel, ThinkingParams> = new Map<
  ThinkingLevel,
  ThinkingParams
>([
  ['high', { mode: 'effort', effort: 'high' }],
  ['mid', { mode: 'effort', effort: 'medium' }],
  ['low', { mode: 'effort', effort: 'low' }],
]);

const reserveOf = (level: ThinkingLevel): number => THINKING_RESERVES.get(level) ?? 0;

function chooseTemperature(signals: Signals): number {
  if (signals.criticality === 'high') return 0;
  if (DELIBERATION_THEMES.has(signals.theme)) return 0.2;
  if (signals.theme === 'redaction_creative' || signals.theme === 'roleplay') return 0.9;
  return 0.7;
}

function chooseThinking(signals: Signals, policy: CallerPolicy): ThinkingLevel {
  const isLatencyStrict = policy.latency_tier === 'very_fast' || policy.latency_tier === 'fast';
  if (isLatencyStrict || policy.budget_tier === 'very_low') return 'off';
  if (!DELIBERATION_THEMES.has(signals.theme)) return 'off';
  if (signals.complexity >= 0.8) return 'high';
  if (signals.complexity >= 0.5) return 'mid';
  return signals.complexity >= 0.3 ? 'low' : 'off';
}

function chooseOutputTokens(signals: Signals): number {
  if (signals.longtask !== 'none') return LONGTASK_OUTPUT_TOKENS;
  const isSmallTalk = signals.theme === 'discussion' && !signals.has_tools;
  return isSmallTalk ? SMALL_TALK_OUTPUT_TOKENS : DEFAULT_OUTPUT_TOKENS;
}

export function buildExecutionPlan(signals: Signals, policy: CallerPolicy): ExecutionPlan {
  const thinkingLevel = chooseThinking(signals, policy);
  return {
    max_tokens: chooseOutputTokens(signals) + reserveOf(thinkingLevel),
    temperature: chooseTemperature(signals),
    thinking_level: thinkingLevel,
  };
}

/**
 * Le plan est commun aux candidats ; chaque tentative le borne au modèle appelé. La
 * réflexion baisse avec le plafond, sinon elle l'épuiserait avant la réponse.
 */
export function fitPlanToModel(plan: ExecutionPlan, model: CatalogueModel): ExecutionPlan {
  if (plan.max_tokens <= model.max_output_tokens) return plan;
  const planned = reserveOf(plan.thinking_level);
  const affordable = Math.min(planned, model.max_output_tokens / 2);
  const [level, reserve] = [...THINKING_RESERVES].find(([, tokens]) => tokens <= affordable) ?? [
    'off',
    0,
  ];
  return {
    ...plan,
    thinking_level: level,
    max_tokens: Math.min(plan.max_tokens - planned + reserve, model.max_output_tokens),
  };
}

/**
 * Anthropic refuse une température modifiée quand la réflexion est active. Une requête
 * critique (température 0) garde sa température ; les autres gardent leur réflexion.
 */
export function toGenerationParams(
  plan: ExecutionPlan,
  capabilities: Pick<ModelCapabilities, 'thinking'>,
): GenerationParams {
  const { max_tokens: maxTokens, temperature } = plan;
  const thinking = THINKING_PARAMS.get(plan.thinking_level);
  const isExclusive = capabilities.thinking === 'anthropic-budget';
  if (!thinking || (isExclusive && temperature === 0)) {
    return { maxTokens, temperature, thinking: { mode: 'off' } };
  }
  return isExclusive ? { maxTokens, thinking } : { maxTokens, temperature, thinking };
}
