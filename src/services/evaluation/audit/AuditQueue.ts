import { extractErrorMessage } from '../../../utils/errorMessages.js';

export interface AuditQueueOptions<T> {
  readonly capacity: number;
  readonly batchSize: number;
  /** Écrit un lot ; doit porter son propre délai maximal. */
  readonly write: (batch: readonly T[]) => Promise<void>;
  readonly onLoss: (reason: string, lostRecords: number) => void;
}

/** L'audit ne bloque ni ne fait échouer un appel : en saturation il perd des lignes, et les compte. */
export class AuditQueue<T> {
  /** Un lot en cours d'écriture y reste jusqu'à son résultat. */
  private readonly pending: T[] = [];
  private draining: Promise<void> | null = null;
  private lost = 0;
  private refusedSinceReport = 0;

  constructor(private readonly options: AuditQueueOptions<T>) {}

  get lostRecords(): number {
    return this.lost;
  }

  get pendingRecords(): number {
    return this.pending.length;
  }

  /** Renvoie `false` si la file est pleine : la ligne est perdue. */
  enqueue(record: T): boolean {
    if (this.pending.length >= this.options.capacity) {
      this.lost += 1;
      this.refusedSinceReport += 1;
      return false;
    }
    this.pending.push(record);
    void this.flush();
    return true;
  }

  flush(): Promise<void> {
    this.draining ??= this.drain();
    return this.draining;
  }

  private async drain(): Promise<void> {
    // Laisse les lignes ajoutées dans la même foulée rejoindre le premier lot.
    await Promise.resolve();
    while (this.pending.length > 0) {
      const batch = this.pending.slice(0, this.options.batchSize);
      const failure = await this.writeBatch(batch);
      this.pending.splice(0, batch.length);
      if (failure !== null) {
        this.lost += batch.length;
        this.options.onLoss(failure, batch.length);
      }
      this.reportRefusals();
    }
    // Dans la même étape que le dernier test : une ligne ajoutée ensuite relance un vidage.
    this.draining = null;
  }

  private async writeBatch(batch: readonly T[]): Promise<string | null> {
    try {
      await this.options.write(batch);
      return null;
    } catch (error: unknown) {
      return extractErrorMessage(error);
    }
  }

  private reportRefusals(): void {
    if (this.refusedSinceReport === 0) return;
    const refused = this.refusedSinceReport;
    this.refusedSinceReport = 0;
    this.options.onLoss("file d'audit pleine", refused);
  }
}
