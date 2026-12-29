import { randomUUID } from 'node:crypto';
import type { EvaluationRepository, EvaluationScoreRecord } from '../audit/EvaluationRepository.js';
import { assessAgent, type AgentAssessment } from './assessAgent.js';

const HOUR_MS = 3_600_000;
const WINDOW_MS = 24 * HOUR_MS;

type GovernanceStore = Pick<EvaluationRepository, 'agentStats' | 'insertScores'>;

/**
 * Note chaque agent sur les 24 dernières heures entières. Une fenêtre calée sur l'heure donne le
 * même résultat si la tâche est relancée. Renvoie les agents à surveiller.
 */
export async function assessAllAgents(
  store: GovernanceStore,
  now: Date,
): Promise<AgentAssessment[]> {
  const end = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const start = new Date(end.getTime() - WINDOW_MS);
  const assessments = (await store.agentStats(start, end)).map(assessAgent);
  await store.insertScores(assessments.map((assessment) => toRecord(assessment, start, end)));
  return assessments.filter(({ severity }) => severity !== 'ok');
}

function toRecord(assessment: AgentAssessment, start: Date, end: Date): EvaluationScoreRecord {
  return {
    id: randomUUID(),
    window_start: start.toISOString(),
    window_end: end.toISOString(),
    ...assessment,
  };
}

export function describeAssessment({ agent_id, severity, score, anomalies }: AgentAssessment) {
  const details = anomalies.map(({ code, value }) => `${code} = ${Number(value.toFixed(2))}`);
  return `${agent_id} : ${severity}, score ${score ?? 'inconnu'} (${details.join(', ')})`;
}
