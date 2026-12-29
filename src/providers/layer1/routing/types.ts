export const USAGES = ['chat', 'coding', 'longtask'] as const;
export type Usage = (typeof USAGES)[number];

export const MODALITIES = ['text', 'image', 'audio', 'video', 'pdf'] as const;
export type Modality = (typeof MODALITIES)[number];

export const LEVELS = ['low', 'mid', 'high'] as const;
export type Level = (typeof LEVELS)[number];

export const COST_TIERS = ['very_low', 'low', 'medium', 'high'] as const;
export type CostTier = (typeof COST_TIERS)[number];

export const LATENCY_TIERS = ['very_fast', 'fast', 'medium', 'slow'] as const;
export type LatencyTier = (typeof LATENCY_TIERS)[number];

/** Contraintes fixées par l'appelant, jamais déduites du texte. */
export interface CallerPolicy {
  budget_tier: CostTier | 'unlimited';
  latency_tier: LatencyTier | 'unlimited';
}

export type ThinkingLevel = 'off' | 'low' | 'mid' | 'high';

export type Theme =
  | 'mathematiques'
  | 'coding'
  | 'physique_chimie'
  | 'logique_formelle'
  | 'droit_legal'
  | 'analyse_donnees'
  | 'medecine_sante'
  | 'discussion'
  | 'redaction_creative'
  | 'traduction'
  | 'recherche_factuelle'
  | 'support_client'
  | 'roleplay'
  | 'indetermine';

export interface RoutingMessage {
  role: string;
  content?: string | ReadonlyArray<Record<string, unknown>> | null;
  tool_calls?: unknown;
}

export interface RoutingRequest {
  messages: readonly RoutingMessage[];
  tools?: readonly unknown[];
  policy: CallerPolicy;
}

/** none : une réponse suffit. indicated : horizon long probable. required : outils + horizon long. */
export type LongtaskNeed = 'none' | 'indicated' | 'required';

export interface ComplexityParts {
  reasoning: number;
  constraints: number;
  tasks: number;
  dependencies: number;
  expertise: number;
}

export interface Signals {
  theme: Theme;
  complexity: number;
  complexity_parts: ComplexityParts;
  context_tokens: number;
  modalities: readonly Modality[];
  criticality: Level;
  longtask: LongtaskNeed;
  has_tools: boolean;
}

export interface RequirementProfile {
  usages: readonly Usage[];
  intelligence_target: number;
  deep_reasoning: boolean;
  context_demand_min: number;
  required_modalities: readonly Modality[];
  instruction_following_min: Level;
  longtask: LongtaskNeed;
  policy: CallerPolicy;
}

export interface ExecutionPlan {
  max_tokens: number;
  temperature: number;
  thinking_level: ThinkingLevel;
}

export interface CatalogueModel {
  id: string;
  usages: readonly Usage[];
  /** Score normalisé 0..1 : intelligence_index / intelligence_reference. */
  intelligence: number;
  deep_reasoning: boolean;
  context_window: number;
  /** Plafond de sortie accepté par le fournisseur ; au-delà, l'API répond 400. */
  max_output_tokens: number;
  modalities: readonly Modality[];
  latency_tier: LatencyTier;
  cost_tier: CostTier;
  instruction_following: Level;
}

/** Instantané fourni par la couche 1 ; le matcher ne lit aucun registre. */
export interface ModelAvailability {
  healthy: boolean;
  /** Marge de quota restante, 0..1. */
  quota_margin: number;
  /** null tant que le modèle n'a jamais été mesuré. */
  latency_p50_ms: number | null;
}

export type KnockoutReason = 'context' | 'modality' | 'instruction_following' | 'longtask';

export interface Relaxation {
  instruction_following: boolean;
  longtask: boolean;
}

export interface RankedModel {
  id: string;
  latency_overshoot: number;
  cost_overshoot: number;
  adequacy_penalty: number;
}

export interface EliminatedModel {
  id: string;
  reasons: readonly KnockoutReason[];
}

export type RoutingOutcome = 'nominal' | 'relaxed' | 'recipe_escalation';

/** Trace observable. Ne contient jamais le texte de la requête. */
export interface RoutingDecision {
  outcome: RoutingOutcome;
  relaxation: Relaxation;
  /** Ordre d'essai transmis à SmartLayer. */
  candidate_ids: readonly string[];
  ranking: readonly RankedModel[];
  eliminated: readonly EliminatedModel[];
  signals: Signals;
  profile: RequirementProfile;
  execution: ExecutionPlan;
}
