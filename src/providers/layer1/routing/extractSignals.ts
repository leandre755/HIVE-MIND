import {
  CONSTRAINT_TERMS,
  DELIBERATION_THEMES,
  DEPENDENCY_TERMS,
  DESTRUCTIVE_ACTIONS,
  EXPERT_TERMS,
  FINANCIAL_ACTIONS,
  OUTWARD_ACTIONS,
  REASONING_TERMS,
  SENSITIVE_DOMAINS,
  SENSITIVE_OBJECTS,
  STRONG_HORIZON_TERMS,
  TASK_TERMS,
  THEME_TERMS,
  WEAK_HORIZON_TERMS,
} from './lexicon.js';
import { measurePayload } from './measurePayload.js';
import { countDistinctTerms, countEnumeratedItems, normalizeText } from './textMatching.js';
import type {
  ComplexityParts,
  Level,
  LongtaskNeed,
  RoutingMessage,
  RoutingRequest,
  Signals,
  Theme,
} from './types.js';

const ANALYZED_HEAD_CHARS = 6_000;
const ANALYZED_TAIL_CHARS = 2_000;
const STRUCTURAL_SCORE = 2;
const CODE_PATTERNS: readonly RegExp[] = [
  /```|Traceback \(|\) =>/u,
  /^[ \t]*at .+:\d+:\d+/mu,
  /^[ \t]*(?:const|def|import) \w/mu,
];
/** Sans « / » : « 12/05 » et « 24/7 » ne sont pas des calculs. */
const MATH_PATTERN = /[∑∫√≤≥≠∀∃∂]|\d\s?[×÷*^+]\s?\d/u;
/** Le « ? » d'une adresse web n'est pas une question. */
const QUESTION_PATTERN = /\?(?=[\s»")]|$)/gu;

/** Leur somme vaut 1. La longueur du texte en est exclue. */
const COMPLEXITY_WEIGHTS: Readonly<ComplexityParts> = {
  reasoning: 0.25,
  constraints: 0.25,
  tasks: 0.2,
  dependencies: 0.15,
  expertise: 0.15,
};

function textOf({ content }: RoutingMessage): string {
  if (typeof content === 'string') return content;
  if (!content) return '';
  return content.map((part) => (typeof part['text'] === 'string' ? part['text'] : '')).join('\n');
}

/** La consigne est au début ou à la fin ; le milieu d'un long message est de la matière. */
function selectInstructionText(text: string): string {
  if (text.length <= ANALYZED_HEAD_CHARS + ANALYZED_TAIL_CHARS) return text;
  return `${text.slice(0, ANALYZED_HEAD_CHARS)}\n${text.slice(-ANALYZED_TAIL_CHARS)}`;
}

function structuralScore(theme: Theme, raw: string): number {
  const looksLikeCode = theme === 'coding' && CODE_PATTERNS.some((pattern) => pattern.test(raw));
  const looksLikeMath = theme === 'mathematiques' && MATH_PATTERN.test(raw);
  return looksLikeCode || looksLikeMath ? STRUCTURAL_SCORE : 0;
}

/** À score égal, un thème de délibération l'emporte : la rigueur d'abord. */
function detectTheme(raw: string, normalized: string): Theme {
  let best: Theme = 'indetermine';
  let bestScore = 0;
  for (const [theme, terms] of THEME_TERMS) {
    const score = countDistinctTerms(normalized, terms) + structuralScore(theme, raw);
    const winsTie =
      score === bestScore && DELIBERATION_THEMES.has(theme) && !DELIBERATION_THEMES.has(best);
    if (score > bestScore || (score > 0 && winsTie)) {
      best = theme;
      bestScore = score;
    }
  }
  return best;
}

/** Ramène un comptage sur 0..1 ; 1 est atteint dès `saturation` indices. */
function saturate(count: number, saturation: number): number {
  return Math.min(1, Math.max(0, count) / saturation);
}

function measureComplexity(raw: string, normalized: string): ComplexityParts {
  const count = (terms: readonly string[]): number => countDistinctTerms(normalized, terms);
  const questions = raw.match(QUESTION_PATTERN)?.length ?? 0;
  return {
    reasoning: saturate(count(REASONING_TERMS), 3),
    constraints: saturate(count(CONSTRAINT_TERMS) + countEnumeratedItems(raw), 3),
    tasks: saturate(count(TASK_TERMS) + questions - 1, 3),
    dependencies: saturate(count(DEPENDENCY_TERMS), 2),
    expertise: saturate(count(EXPERT_TERMS), 2),
  };
}

function weighComplexity(parts: ComplexityParts): number {
  const total =
    COMPLEXITY_WEIGHTS.reasoning * parts.reasoning +
    COMPLEXITY_WEIGHTS.constraints * parts.constraints +
    COMPLEXITY_WEIGHTS.tasks * parts.tasks +
    COMPLEXITY_WEIGHTS.dependencies * parts.dependencies +
    COMPLEXITY_WEIGHTS.expertise * parts.expertise;
  return Math.round(total * 100) / 100;
}

function detectCriticality(normalized: string, hasTools: boolean): Level {
  const mentions = (terms: readonly string[]): boolean => countDistinctTerms(normalized, terms) > 0;
  const isDestructive = mentions(DESTRUCTIVE_ACTIONS);
  if (mentions(FINANCIAL_ACTIONS) || (isDestructive && mentions(SENSITIVE_OBJECTS))) return 'high';
  if (mentions(SENSITIVE_DOMAINS)) return hasTools ? 'high' : 'mid';
  return isDestructive || mentions(OUTWARD_ACTIONS) ? 'mid' : 'low';
}

function detectLongtask(normalized: string, hasTools: boolean): LongtaskNeed {
  const hasLongHorizon =
    countDistinctTerms(normalized, STRONG_HORIZON_TERMS) > 0 ||
    countDistinctTerms(normalized, WEAK_HORIZON_TERMS) >= 2;
  if (!hasLongHorizon) return 'none';
  return hasTools ? 'required' : 'indicated';
}

/**
 * Le sens est lu dans le dernier message utilisateur seul : le prompt système et
 * l'historique fausseraient thème et criticité. La taille porte sur tout le payload.
 */
export function extractSignals(request: RoutingRequest): Signals {
  const lastUserMessage = [...request.messages].reverse().find(({ role }) => role === 'user');
  const raw = lastUserMessage ? selectInstructionText(textOf(lastUserMessage)) : '';
  const normalized = normalizeText(raw);
  const hasTools = (request.tools?.length ?? 0) > 0;
  const { tokens, modalities } = measurePayload(request);
  const complexityParts = measureComplexity(raw, normalized);
  return {
    theme: detectTheme(raw, normalized),
    complexity: weighComplexity(complexityParts),
    complexity_parts: complexityParts,
    context_tokens: tokens,
    modalities,
    criticality: detectCriticality(normalized, hasTools),
    longtask: detectLongtask(normalized, hasTools),
    has_tools: hasTools,
  };
}
