/** Un secret plus court se confondrait avec des mots ordinaires. */
export const SHORTEST_TRACKED = 8;
const MOST_TRACKED = 500;

/**
 * Les façons dont une valeur s'écrit dans un texte : telle quelle, dans un JSON (certains
 * échappent aussi « / »), ou dans un JSON recopié dans un autre. La plus longue d'abord.
 */
export function writtenForms(value: string): string[] {
  const once = JSON.stringify(value).slice(1, -1);
  const twice = JSON.stringify(once).slice(1, -1);
  return [...new Set([twice, once.replaceAll('/', '\\/'), once, value])];
}

export interface WrittenSecret {
  readonly secret: string;
  /** La forme à chercher dans un texte. */
  readonly written: string;
  /** Repéré avant une coupe, et non remis à un outil. */
  readonly isSpotted: boolean;
}

function track(values: Set<string>, value: string): void {
  if (value.length < SHORTEST_TRACKED) return;
  values.delete(value);
  values.add(value);
  if (values.size <= MOST_TRACKED) return;
  const [oldest] = values;
  values.delete(oldest);
}

const longestFirst = (left: string, right: string): number => right.length - left.length;

/**
 * Secrets à reconnaître depuis le démarrage, par leur seule valeur. Hors de son contexte, un mot
 * de passe n'a plus de forme reconnaissable : seule sa valeur exacte permet de le masquer dans la
 * sortie d'un outil, dans l'historique et dans ce qui part vers une conversation.
 */
export class ReleasedSecrets {
  /** Remis à un outil : masqués aussi dans ce qui est affiché. */
  private readonly values = new Set<string>();
  /** Repérés avant une coupe : masqués seulement dans ce qui part vers un modèle. */
  private readonly seen = new Set<string>();
  private cachedForms: readonly WrittenSecret[] | undefined;

  add(value: string): void {
    track(this.values, value);
    this.cachedForms = undefined;
  }

  remember(value: string): void {
    track(this.seen, value);
    this.cachedForms = undefined;
  }

  /** Les secrets remis, du plus long au plus court : un secret peut en contenir un autre. */
  all(): string[] {
    return [...this.values].sort(longestFirst);
  }

  /** Tout ce que le masquage cherche, la forme la plus longue d'abord. */
  written(): readonly WrittenSecret[] {
    this.cachedForms ??= [...new Set([...this.values, ...this.seen])]
      .flatMap((secret) => {
        const isSpotted = !this.values.has(secret);
        return writtenForms(secret).map((written) => ({ secret, written, isSpotted }));
      })
      .sort((left, right) => longestFirst(left.written, right.written));
    return this.cachedForms;
  }

  /** Pour un texte affiché : un outil peut y recopier la commande qu'il a exécutée. */
  hideIn(text: string): string {
    return this.all().reduce((cleaned, value) => cleaned.replaceAll(value, '[secret]'), text);
  }
}

export const releasedSecrets = new ReleasedSecrets();
