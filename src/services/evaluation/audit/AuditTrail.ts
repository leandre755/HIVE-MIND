import { setTimeout as delay } from 'node:timers/promises';
import { extractErrorMessage } from '../../../utils/errorMessages.js';
import { AuditQueue } from './AuditQueue.js';
import { buildCallRecord, type AuditedCall } from './buildCallRecord.js';
import type { EvaluationCallRecord, EvaluationRepository } from './EvaluationRepository.js';
import { MessageHistory } from './MessageHistory.js';

const CAPACITY = 500;
const BATCH_SIZE = 50;
/** L'arrêt complet du bot dispose de 10 s, à partager avec les autres étapes. */
const CLOSE_TIMEOUT_MS = 3_000;

type CallWriter = Pick<EvaluationRepository, 'verifyAccess' | 'insertCalls'>;

/** Journal des appels. Inactif, et sans effet, tant que `start` n'a pas réussi. */
export class AuditTrail {
  private queue: AuditQueue<EvaluationCallRecord> | null = null;
  private readonly history = new MessageHistory();
  private unbuildable = 0;

  get lostRecords(): number {
    return this.unbuildable + (this.queue?.lostRecords ?? 0);
  }

  async start(repository: CallWriter): Promise<boolean> {
    if (this.queue) return true;
    try {
      await repository.verifyAccess();
    } catch (error: unknown) {
      console.error(`[Audit] Désactivé : ${extractErrorMessage(error)}`);
      return false;
    }
    this.queue ??= new AuditQueue({
      capacity: CAPACITY,
      batchSize: BATCH_SIZE,
      write: (batch) => repository.insertCalls(batch),
      onLoss: (reason, lostRecords) => {
        this.history.forgetAll();
        console.error(`[Audit] ${lostRecords} ligne(s) perdue(s) : ${reason}`);
      },
    });
    return true;
  }

  /** N'attend pas l'écriture et ne lève jamais : l'appel audité a déjà sa réponse. */
  record(call: AuditedCall): void {
    if (!this.queue) return;
    try {
      this.enqueue(this.queue, call);
    } catch (error: unknown) {
      this.unbuildable += 1;
      console.error(`[Audit] 1 ligne perdue : ${extractErrorMessage(error)}`);
    }
  }

  private enqueue(queue: AuditQueue<EvaluationCallRecord>, call: AuditedCall): void {
    const { agent_id, trace_id } = call.context;
    const delta = call.maskedMessages
      ? this.history.takeNew(`${trace_id}:${agent_id}`, call.maskedMessages)
      : null;
    const isKept = queue.enqueue(buildCallRecord(call, delta));
    if (!isKept) this.history.forgetAll();
  }

  /** Écrit ce qui reste, dans la limite du délai. */
  async close(timeoutMs = CLOSE_TIMEOUT_MS): Promise<void> {
    if (!this.queue) return;
    const timer = new AbortController();
    const timeout = delay(timeoutMs, undefined, { signal: timer.signal }).catch(() => undefined);
    await Promise.race([this.queue.flush(), timeout]);
    timer.abort();
    const { pendingRecords } = this.queue;
    if (pendingRecords > 0) {
      console.error(`[Audit] Arrêt avec ${pendingRecords} ligne(s) non écrite(s).`);
    }
  }
}

export const auditTrail = new AuditTrail();
