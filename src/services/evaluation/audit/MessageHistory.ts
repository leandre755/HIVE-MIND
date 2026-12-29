import { createHash } from 'node:crypto';

/** Au-delà, la conversation la plus ancienne est oubliée et sera réenregistrée en entier. */
const MAX_TRACKED = 200;

interface Recorded {
  readonly count: number;
  readonly hash: string;
}

export interface MessageDelta {
  /** Empreinte des messages déjà enregistrés, ou `null` si `messages` contient tout. */
  readonly prefixHash: string | null;
  readonly messages: readonly object[];
}

/** Une boucle ReAct renvoie tout l'historique à chaque tour : seuls ses ajouts sont conservés. */
export class MessageHistory {
  private readonly recorded = new Map<string, Recorded>();

  takeNew(key: string, messages: readonly object[]): MessageDelta {
    const previous = this.recorded.get(key);
    const hash = createHash('sha256');
    let prefixHash: string | null = null;
    for (const [index, message] of messages.entries()) {
      hash.update(JSON.stringify(message)).update('\n');
      if (index + 1 === previous?.count) prefixHash = hash.copy().digest('hex');
    }
    this.remember(key, { count: messages.length, hash: hash.digest('hex') });

    // Un historique résumé ou modifié n'est plus la suite du précédent.
    if (previous === undefined || prefixHash !== previous.hash) {
      return { prefixHash: null, messages };
    }
    return { prefixHash, messages: messages.slice(previous.count) };
  }

  /** Après une perte : la suite ne doit pas s'appuyer sur une ligne absente. */
  forgetAll(): void {
    this.recorded.clear();
  }

  private remember(key: string, state: Recorded): void {
    this.recorded.delete(key);
    this.recorded.set(key, state);
    const [oldest] = this.recorded.keys();
    if (this.recorded.size > MAX_TRACKED) this.recorded.delete(oldest);
  }
}
