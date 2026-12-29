import { CHAT_THEMES, DELIBERATION_THEMES } from './lexicon.js';
import type { CallerPolicy, RequirementProfile, Signals, Usage } from './types.js';

const LONGTASK_CONTEXT_MARGIN = 20_000;
const DEEP_REASONING_THRESHOLD = 0.7;

function requestedUsages({ theme, longtask }: Signals): Usage[] {
  const usages: Usage[] = [];
  if (CHAT_THEMES.has(theme)) usages.push('chat');
  if (theme === 'coding') usages.push('coding');
  if (longtask !== 'none') usages.push('longtask');
  return usages;
}

export function buildProfile(signals: Signals, policy: CallerPolicy): RequirementProfile {
  const isDeliberation = DELIBERATION_THEMES.has(signals.theme);
  const contextMargin = signals.longtask === 'none' ? 0 : LONGTASK_CONTEXT_MARGIN;
  return {
    usages: requestedUsages(signals),
    intelligence_target: Math.min(1, 0.2 + (isDeliberation ? 0.3 : 0) + 0.4 * signals.complexity),
    deep_reasoning: isDeliberation && signals.complexity >= DEEP_REASONING_THRESHOLD,
    context_demand_min: signals.context_tokens + contextMargin,
    required_modalities: signals.modalities,
    instruction_following_min: signals.criticality,
    longtask: signals.longtask,
    policy,
  };
}
