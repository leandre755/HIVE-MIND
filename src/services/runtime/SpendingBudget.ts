import { extractErrorMessage } from '../../utils/errorMessages.js';

export type BudgetPeriod = 'day' | 'month';

export interface BudgetLimits {
  daily_usd: number;
  monthly_usd: number;
}

/** Cumuls partagés entre redémarrages. */
export interface SpendingStore {
  /** Ajoute `amount` au cumul de `key` et rend le nouveau total. */
  add(key: string, amount: number, ttlSeconds: number): Promise<number>;
}

const DEFAULT_LIMITS: BudgetLimits = { daily_usd: 2, monthly_usd: 20 };
const DEFAULT_TIME_ZONE = 'Europe/Paris';
/** Les cumuls sont des entiers : Redis les additionne alors sans erreur d'arrondi. */
const UNITS_PER_USD = 1_000_000_000;
const SECONDS_PER_DAY = 86_400;

/** Dépense de la période en cours, jour ou mois. Repart de zéro dès que la période change. */
class PeriodSpending {
  private currentKey = '';
  private spent = 0;
  /** Part de `spent` que le stockage n'a pas encore reçue. */
  private unsaved = 0;

  constructor(
    private readonly limitUsd: number,
    /** Longueur du préfixe de `AAAA-MM-JJ` qui identifie la période. */
    private readonly keyLength: number,
    private readonly ttlSeconds: number,
  ) {}

  public spentUsd(date: string): number {
    this.startPeriodOf(date);
    return this.spent / UNITS_PER_USD;
  }

  public usageRatio(date: string): number {
    return this.spentUsd(date) / this.limitUsd;
  }

  public add(date: string, costUsd: number): void {
    this.startPeriodOf(date);
    const amount = Math.round(costUsd * UNITS_PER_USD);
    this.spent += amount;
    this.unsaved += amount;
  }

  /** Envoie la part non enregistrée et reprend le total du stockage, qui survit aux redémarrages. */
  public async synchronize(date: string, store: SpendingStore): Promise<void> {
    this.startPeriodOf(date);
    const key = this.currentKey;
    const amount = this.unsaved;
    this.unsaved = 0;
    try {
      const total = await store.add(`budget:${key}`, amount, this.ttlSeconds);
      // Un autre envoi peut être en route : son montant est dans `spent`, pas encore dans `total`.
      if (key === this.currentKey) this.spent = Math.max(this.spent, total);
    } catch (error: unknown) {
      if (key === this.currentKey) this.unsaved += amount;
      throw error;
    }
  }

  private startPeriodOf(date: string): void {
    const key = date.slice(0, this.keyLength);
    if (key === this.currentKey) return;
    this.currentKey = key;
    this.spent = 0;
    this.unsaved = 0;
  }
}

/** Budget du jour et budget du mois : le premier atteint arrête les appels payants. */
export class SpendingBudget {
  private readonly day: PeriodSpending;
  private readonly month: PeriodSpending;
  private readonly calendar: Intl.DateTimeFormat;

  constructor(
    public readonly limits: BudgetLimits = DEFAULT_LIMITS,
    timeZone: string = DEFAULT_TIME_ZONE,
    /** Sans stockage, les dépenses ne vivent qu'en mémoire. */
    private readonly store?: SpendingStore,
  ) {
    this.day = new PeriodSpending(limits.daily_usd, 'AAAA-MM-JJ'.length, 3 * SECONDS_PER_DAY);
    this.month = new PeriodSpending(limits.monthly_usd, 'AAAA-MM'.length, 62 * SECONDS_PER_DAY);
    // Le format canadien anglais écrit les dates AAAA-MM-JJ.
    this.calendar = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }

  /** Compte la dépense tout de suite en mémoire ; l'enregistrement suit sans retarder l'appel. */
  public add(costUsd: number): void {
    const date = this.today();
    this.day.add(date, costUsd);
    this.month.add(date, costUsd);
    void this.synchronize();
  }

  /** 0 : rien de dépensé ; 1 : budget de la période la plus entamée atteint. */
  public usageRatio(): number {
    const date = this.today();
    return Math.max(this.day.usageRatio(date), this.month.usageRatio(date));
  }

  /** Période dont le budget est atteint. Le mois prime : il bloque plus longtemps. */
  public exhaustedPeriod(): BudgetPeriod | null {
    const date = this.today();
    if (this.month.usageRatio(date) >= 1) return 'month';
    return this.day.usageRatio(date) >= 1 ? 'day' : null;
  }

  public spentUsd(): Record<BudgetPeriod, number> {
    const date = this.today();
    return { day: this.day.spentUsd(date), month: this.month.spentUsd(date) };
  }

  /** Reprend les dépenses déjà enregistrées et enregistre celles qui ne le sont pas encore. */
  public async synchronize(): Promise<void> {
    if (!this.store) return;
    const date = this.today();
    try {
      await Promise.all([
        this.day.synchronize(date, this.store),
        this.month.synchronize(date, this.store),
      ]);
    } catch (error: unknown) {
      console.warn(
        '[FinOps] ⚠️ Dépense non enregistrée, nouvel essai au prochain appel :',
        extractErrorMessage(error),
      );
    }
  }

  private today(): string {
    return this.calendar.format(new Date());
  }
}
