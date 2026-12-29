import type { SupabaseClient } from '@supabase/supabase-js';
import { describeError } from '../../../utils/errorMessages.js';
import type { AgentAssessment, AgentWindowStats } from '../governance/assessAgent.js';

/** Une ligne de `public.evaluation_calls`. Tout contenu y est déjà masqué. */
export interface EvaluationCallRecord {
  readonly id: string;
  readonly created_at: string;
  readonly agent_id: string;
  readonly trace_id: string;
  readonly chat_ref: string | null;
  readonly kind: 'chat' | 'embedding' | 'media' | 'transcription' | 'speech';
  readonly family: string | null;
  readonly model: string | null;
  readonly status: 'success' | 'failure' | 'blocked';
  readonly latency_ms: number;
  readonly tokens_in: number | null;
  readonly tokens_out: number | null;
  readonly cost_usd: number | null;
  readonly redactions: Readonly<Record<string, number>>;
  readonly quality_issues: readonly string[];
  readonly routing: Readonly<Record<string, unknown>> | null;
  readonly prefix_hash: string | null;
  readonly request_delta: readonly unknown[] | null;
  readonly response: Readonly<Record<string, unknown>> | null;
  readonly is_truncated: boolean;
}

/** Une ligne de `public.evaluation_events`. */
export interface EvaluationEventRecord {
  readonly id: string;
  readonly created_at: string;
  readonly agent_id: string;
  readonly trace_id: string | null;
  readonly kind: 'tool_success' | 'tool_failure' | 'out_of_topology_tool';
  readonly name: string;
  /** Message d'erreur masqué. */
  readonly detail: string | null;
}

/** Une ligne de `public.evaluation_scores`. */
export interface EvaluationScoreRecord extends AgentAssessment {
  readonly id: string;
  readonly window_start: string;
  readonly window_end: string;
}

/** Une note `warning` ou `critical`. */
export interface FlaggedScore extends EvaluationScoreRecord {
  readonly severity: 'warning' | 'critical';
}

/** Une ligne de `public.optimization_recommendations`, au statut `proposed` par défaut. */
export interface RecommendationRecord {
  readonly id: string;
  readonly agent_id: string;
  readonly score_id: string;
  readonly target: 'prompt' | 'tools' | 'model' | 'configuration';
  readonly diagnosis: string;
  readonly proposal: string;
}

/** Une ligne de `public.agent_blocks`. */
export interface AgentBlockRecord {
  readonly id: string;
  readonly agent_id: string;
  readonly reason: string;
  readonly approved_by: string;
  readonly expires_at: string;
}

export type ActiveBlock = Pick<AgentBlockRecord, 'agent_id' | 'expires_at'>;

const CALLS_TABLE = 'evaluation_calls';
const EVENTS_TABLE = 'evaluation_events';
const SCORES_TABLE = 'evaluation_scores';
const RECOMMENDATIONS_TABLE = 'optimization_recommendations';
const BLOCKS_TABLE = 'agent_blocks';
const EXCERPTS_PER_KIND = 5;
const PERMISSION_DENIED = '42501';
const DEFAULT_TIMEOUT_MS = 5_000;
/** Purge et statistiques parcourent les tables : elles ont droit à plus de temps. */
const SCAN_TIMEOUT_MS = 60_000;

export interface PurgeResult {
  /** Appels dont le contenu a été vidé ; leurs métadonnées restent. */
  readonly emptied: number;
  /** Appels supprimés entièrement. */
  readonly deleted: number;
}

interface DatabaseFailure {
  readonly message: string;
  readonly code?: string;
}

/** Seul accès du service d'évaluation à Supabase. Chaque méthode lève une erreur en cas d'échec. */
export class EvaluationRepository {
  constructor(
    private readonly client: SupabaseClient,
    private readonly timeoutMs: number = DEFAULT_TIMEOUT_MS,
  ) {}

  /**
   * Une clé publique n'a aucun droit sur ces tables, et un script SQL ancien n'a pas `kind` :
   * mieux vaut le savoir avant le premier appel.
   */
  async verifyAccess(): Promise<void> {
    const { error, status } = await this.client
      .from(CALLS_TABLE)
      .select('id, kind')
      .limit(1)
      .retry(false)
      .abortSignal(AbortSignal.timeout(this.timeoutMs));
    if (error) throw toError(error, status);
  }

  insertCalls(records: readonly EvaluationCallRecord[]): Promise<void> {
    return this.insert(CALLS_TABLE, records);
  }

  insertEvents(records: readonly EvaluationEventRecord[]): Promise<void> {
    return this.insert(EVENTS_TABLE, records);
  }

  private async insert(table: string, records: readonly object[]): Promise<void> {
    if (records.length === 0) return;
    const { error, status } = await this.client
      .from(table)
      .insert([...records])
      .abortSignal(AbortSignal.timeout(this.timeoutMs));
    if (error) throw toError(error, status);
  }

  async agentStats(start: Date, end: Date): Promise<AgentWindowStats[]> {
    const { data, error, status } = await this.client
      .rpc('evaluation_agent_stats', {
        window_start: start.toISOString(),
        window_end: end.toISOString(),
      })
      .abortSignal(AbortSignal.timeout(SCAN_TIMEOUT_MS));
    if (error) throw toError(error, status);
    return data as AgentWindowStats[];
  }

  /** Une fenêtre déjà notée est gardée : une recommandation peut s'y référer. */
  async insertScores(records: readonly EvaluationScoreRecord[]): Promise<void> {
    if (records.length === 0) return;
    const { error, status } = await this.client
      .from(SCORES_TABLE)
      .upsert([...records], { onConflict: 'agent_id,window_start', ignoreDuplicates: true })
      .abortSignal(AbortSignal.timeout(this.timeoutMs));
    if (error) throw toError(error, status);
  }

  /** Les plus récentes d'abord : l'API ne renvoie pas plus de 1 000 lignes. */
  async flaggedScores(since: Date): Promise<FlaggedScore[]> {
    const { data, error, status } = await this.client
      .from(SCORES_TABLE)
      .select('id, agent_id, window_start, window_end, severity, score, anomalies')
      .neq('severity', 'ok')
      .gte('window_end', since.toISOString())
      .order('window_start', { ascending: false })
      .abortSignal(AbortSignal.timeout(this.timeoutMs));
    if (error) throw toError(error, status);
    return data as FlaggedScore[];
  }

  async agentsAwaitingDecision(): Promise<string[]> {
    const { data, error, status } = await this.client
      .from(RECOMMENDATIONS_TABLE)
      .select('agent_id')
      .eq('status', 'proposed')
      .abortSignal(AbortSignal.timeout(this.timeoutMs));
    if (error) throw toError(error, status);
    return (data as { agent_id: string }[]).map(({ agent_id }) => agent_id);
  }

  /** Les derniers appels et outils en défaut de la fenêtre notée. Leur contenu est déjà masqué. */
  async anomalyExcerpts(score: EvaluationScoreRecord): Promise<object[]> {
    const calls = this.client
      .from(CALLS_TABLE)
      .select('status, model, quality_issues, request_delta, response')
      .eq('kind', 'chat')
      .or('status.eq.failure,quality_issues.neq.{}');
    const events = this.client
      .from(EVENTS_TABLE)
      .select('kind, name, detail')
      .neq('kind', 'tool_success');
    const results = await Promise.all(
      [calls, events].map((query) =>
        query
          .eq('agent_id', score.agent_id)
          .gte('created_at', score.window_start)
          .lt('created_at', score.window_end)
          .order('created_at', { ascending: false })
          .limit(EXCERPTS_PER_KIND)
          .abortSignal(AbortSignal.timeout(this.timeoutMs)),
      ),
    );
    return results.flatMap(({ data, error, status }) => {
      if (error) throw toError(error, status);
      return data as object[];
    });
  }

  insertRecommendation(record: RecommendationRecord): Promise<void> {
    return this.insert(RECOMMENDATIONS_TABLE, [record]);
  }

  insertBlock(record: AgentBlockRecord): Promise<void> {
    return this.insert(BLOCKS_TABLE, [record]);
  }

  /** Une seule tentative : le premier appel d'un agent attend cette réponse. */
  async activeBlocks(now: Date): Promise<ActiveBlock[]> {
    const { data, error, status } = await this.client
      .from(BLOCKS_TABLE)
      .select('agent_id, expires_at')
      .is('lifted_at', null)
      .gt('expires_at', now.toISOString())
      .retry(false)
      .abortSignal(AbortSignal.timeout(this.timeoutMs));
    if (error) throw toError(error, status);
    return data as ActiveBlock[];
  }

  async purge(contentDays: number, metadataDays: number): Promise<PurgeResult> {
    const { data, error, status } = await this.client
      .rpc('purge_evaluation_data', { content_days: contentDays, metadata_days: metadataDays })
      .abortSignal(AbortSignal.timeout(SCAN_TIMEOUT_MS));
    if (error) throw toError(error, status);
    const [result] = data as PurgeResult[];
    return result;
  }
}

function toError(failure: DatabaseFailure, status: number): Error {
  if (failure.code === PERMISSION_DENIED) {
    return new Error(
      "La clé Supabase n'a pas accès aux tables d'évaluation. Mettez la clé secrète (sb_secret_...) dans SUPABASE_KEY.",
      { cause: failure },
    );
  }
  const message = failure.message || `HTTP ${status}`;
  return new Error(describeError({ ...failure, message, status }), { cause: failure });
}
