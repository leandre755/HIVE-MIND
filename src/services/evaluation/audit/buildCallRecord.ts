import { randomUUID } from 'node:crypto';
import type { TokenUsage } from '../../../providers/types.js';
import type { AgentContext } from '../agentContext.js';
import type { EvaluationCallRecord } from './EvaluationRepository.js';
import type { MessageDelta } from './MessageHistory.js';
import { storableMessages, storableObject } from './storableContent.js';

export interface AuditedCall {
  /** `chat` par défaut. */
  readonly kind?: EvaluationCallRecord['kind'];
  readonly context: AgentContext;
  readonly status: EvaluationCallRecord['status'];
  readonly startedAt: Date;
  readonly durationMs: number;
  readonly family?: string;
  readonly model?: string;
  readonly usage?: TokenUsage;
  readonly costUsd?: number;
  readonly redactions?: Readonly<Record<string, number>>;
  readonly qualityIssues?: readonly string[];
  readonly routing?: Readonly<Record<string, unknown>>;
  /** Déjà masqués. Absents si le masquage a échoué : rien n'est alors conservé du contenu. */
  readonly maskedMessages?: readonly object[];
  readonly maskedResponse?: object;
}

/** `delta` vient de `maskedMessages` ; `null` quand ils sont absents. */
export function buildCallRecord(
  call: AuditedCall,
  delta: MessageDelta | null,
): EvaluationCallRecord {
  const request = delta && storableMessages(delta.messages);
  const response = call.maskedResponse ? storableObject(call.maskedResponse) : null;
  return {
    id: randomUUID(),
    created_at: call.startedAt.toISOString(),
    agent_id: call.context.agent_id,
    trace_id: call.context.trace_id,
    chat_ref: call.context.chat_ref,
    kind: call.kind ?? 'chat',
    family: call.family ?? null,
    model: call.model ?? null,
    status: call.status,
    latency_ms: Math.max(0, Math.round(call.durationMs)),
    tokens_in: wholeNumber(call.usage?.prompt_tokens),
    tokens_out: wholeNumber(call.usage?.completion_tokens),
    cost_usd: call.costUsd ?? null,
    redactions: call.redactions ?? {},
    quality_issues: call.qualityIssues ?? [],
    routing: call.routing ?? null,
    prefix_hash: delta?.prefixHash ?? null,
    request_delta: request?.content ?? null,
    response: response?.content ?? null,
    is_truncated: Boolean(request?.isTruncated || response?.isTruncated),
  };
}

/** Une valeur non entière ferait refuser tout le lot par la base. */
function wholeNumber(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) ? Math.round(value) : null;
}
