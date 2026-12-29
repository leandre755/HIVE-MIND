/** Un secret plus court se confondrait avec des mots ordinaires. */
const SHORTEST_TRACKED = 8;
const MOST_TRACKED = 500;

/**
 * Secrets remis à un outil depuis le démarrage. Hors de son contexte, un mot de passe n'a plus
 * de forme reconnaissable : seule sa valeur exacte permet de le masquer dans la sortie de l'outil,
 * dans l'historique et dans ce qui part vers une conversation.
 */
export class ReleasedSecrets {
  private readonly values = new Set<string>();

  add(value: string): void {
    if (value.length < SHORTEST_TRACKED) return;
    this.values.delete(value);
    this.values.add(value);
    if (this.values.size <= MOST_TRACKED) return;
    const [oldest] = this.values;
    this.values.delete(oldest);
  }

  /** Du plus long au plus court : un secret peut en contenir un autre. */
  all(): string[] {
    return [...this.values].sort((left, right) => right.length - left.length);
  }

  /** Pour un texte affiché : un outil peut y recopier la commande qu'il a exécutée. */
  hideIn(text: string): string {
    return this.all().reduce((cleaned, value) => cleaned.replaceAll(value, '[secret]'), text);
  }
}

export const releasedSecrets = new ReleasedSecrets();
