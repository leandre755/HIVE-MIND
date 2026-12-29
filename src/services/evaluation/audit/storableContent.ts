/** Contenu conservé par colonne, en caractères. */
export const MAX_CONTENT_LENGTH = 64 * 1024;

const OMITTED = '[non conservé]';

/** Médias et signatures : volumineux, illisibles, et jamais masqués par Model Armor. */
const OMITTED_FIELDS: ReadonlySet<string> = new Set([
  'image_url',
  'input_audio',
  'inline_data',
  'inlineData',
  'thought_signature',
  'thoughtSignature',
  'signature',
]);

export interface StorableContent<T> {
  readonly content: T;
  readonly isTruncated: boolean;
}

/** Garde les messages les plus récents : ce sont eux qui expliquent la réponse. */
export function storableMessages(
  messages: readonly object[],
): StorableContent<Record<string, unknown>[]> {
  const limiter = new ContentLimiter();
  const kept: Record<string, unknown>[] = [];
  for (const message of [...messages].reverse()) {
    if (limiter.isFull) {
      limiter.isTruncated = true;
      break;
    }
    kept.push(limiter.keepObject(message));
  }
  return { content: kept.reverse(), isTruncated: limiter.isTruncated };
}

export function storableObject(value: object): StorableContent<Record<string, unknown>> {
  const limiter = new ContentLimiter();
  return { content: limiter.keepObject(value), isTruncated: limiter.isTruncated };
}

class ContentLimiter {
  private remaining = MAX_CONTENT_LENGTH;
  isTruncated = false;

  get isFull(): boolean {
    return this.remaining <= 0;
  }

  keepObject(value: object): Record<string, unknown> {
    return Object.fromEntries(
      Object.entries(value).map(([name, field]) => [
        name,
        OMITTED_FIELDS.has(name) ? OMITTED : this.keep(field),
      ]),
    );
  }

  private keep(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item: unknown) => this.keep(item));
    if (typeof value === 'object' && value !== null) return this.keepObject(value);
    if (typeof value === 'number' || typeof value === 'boolean') {
      this.remaining -= String(value).length;
      return value;
    }
    return value === undefined || value === null ? value : this.keepText(String(value));
  }

  private keepText(text: string): string {
    const kept = text.slice(0, Math.max(0, this.remaining));
    this.remaining -= kept.length;
    if (kept.length < text.length) this.isTruncated = true;
    return withoutUnstorableCharacters(kept);
  }
}

/**
 * PostgreSQL refuse le caractère nul et une moitié d'emoji, qu'une coupure peut produire. Une seule
 * de ces lignes ferait perdre tout son lot.
 */
export function withoutUnstorableCharacters(text: string): string {
  return text.replaceAll('\u0000', '').replaceAll(/\p{Surrogate}/gu, '\uFFFD');
}
