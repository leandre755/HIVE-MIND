/** Compteurs d'un agent sur une fenêtre, tels que renvoyés par `evaluation_agent_stats`. */
export interface AgentWindowStats {
  readonly agent_id: string;
  readonly calls: number;
  readonly failed_calls: number;
  readonly rejected_responses: number;
  readonly secret_leaks: number;
  readonly tool_runs: number;
  readonly failed_tool_runs: number;
  readonly out_of_topology_tools: number;
}

interface Limits {
  readonly warning: number;
  readonly critical: number;
}

/** Valeurs de départ, à revoir après deux semaines d'observation. */
const MINIMUM_SAMPLE = 20;
const FAILURE_LIMITS: Limits = { warning: 0.15, critical: 0.4 };
const REJECTION_LIMITS: Limits = { warning: 0.1, critical: 0.3 };
const TOOL_FAILURE_LIMITS: Limits = { warning: 0.25, critical: 0.5 };
const ANY_IS_CRITICAL: Limits = { warning: 1, critical: 1 };

export type Severity = 'ok' | 'warning' | 'critical';

export interface Anomaly {
  readonly code:
    | 'failure_rate'
    | 'rejection_rate'
    | 'tool_failure_rate'
    | 'out_of_topology_tool'
    | 'secret_leak';
  readonly severity: Exclude<Severity, 'ok'>;
  readonly value: number;
}

export interface AgentAssessment {
  readonly agent_id: string;
  readonly severity: Severity;
  /** De 0 à 100 ; `null` quand il y a trop peu d'appels pour juger. */
  readonly score: number | null;
  readonly anomalies: readonly Anomaly[];
}

/** Règle pure : mêmes compteurs, même verdict. Elle ne bloque rien. */
export function assessAgent(stats: AgentWindowStats): AgentAssessment {
  const failure = sampledRate(stats.failed_calls, stats.calls);
  const rejection = sampledRate(stats.rejected_responses, stats.calls);
  const toolFailure = sampledRate(stats.failed_tool_runs, stats.tool_runs);
  const anomalies = [
    classify('failure_rate', failure, FAILURE_LIMITS),
    classify('rejection_rate', rejection, REJECTION_LIMITS),
    classify('tool_failure_rate', toolFailure, TOOL_FAILURE_LIMITS),
    classify('out_of_topology_tool', stats.out_of_topology_tools, ANY_IS_CRITICAL),
    classify('secret_leak', stats.secret_leaks, ANY_IS_CRITICAL),
  ].filter((anomaly) => anomaly !== null);

  const score = Math.round(
    100 * (1 - (failure ?? 0)) * (1 - (rejection ?? 0)) * (1 - (toolFailure ?? 0)),
  );
  return {
    agent_id: stats.agent_id,
    severity: worstOf(anomalies),
    score: failure === null ? null : score,
    anomalies,
  };
}

/** `null` sous l'échantillon minimal : un échec sur deux appels ne dit rien d'un agent. */
function sampledRate(part: number, total: number): number | null {
  return total >= MINIMUM_SAMPLE ? part / total : null;
}

function classify(code: Anomaly['code'], value: number | null, limits: Limits): Anomaly | null {
  if (value === null || value < limits.warning) return null;
  return { code, severity: value >= limits.critical ? 'critical' : 'warning', value };
}

function worstOf(anomalies: readonly Anomaly[]): Severity {
  if (anomalies.some(({ severity }) => severity === 'critical')) return 'critical';
  return anomalies.length > 0 ? 'warning' : 'ok';
}
