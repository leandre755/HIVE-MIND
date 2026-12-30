/**
 * Décide de ce qu'une commande texte dit dans la conversation.
 * Le modèle, lui, lit `message` tel quel quand le module est appelé comme outil.
 */

/** Seul texte qu'une personne lit après une panne. La cause reste dans le terminal. */
export const GENERIC_FAILURE_MESSAGE = "Oups, j'ai bugué 😅 Réessaie !";

export interface CommandResult {
  readonly success?: boolean;
  readonly message?: string;
  readonly error?: unknown;
  /** `message` peut-il être montré à la personne ? Par défaut : seulement après un succès. */
  readonly userFacing?: boolean;
}

/**
 * Masqué par défaut : un échec n'atteint la conversation que si le module l'a déclaré `userFacing`.
 * @returns le texte à envoyer, ou `null` quand il n'y a rien à dire.
 */
export async function textCommandReply(
  command: string,
  run: () => Promise<CommandResult | undefined>,
): Promise<string | null> {
  try {
    const result = await run();
    const isShowable = result?.userFacing ?? result?.success === true;
    if (isShowable) return result?.message || null;
    if (result?.success === true) return null;

    console.error('[Core] ❌ Commande %s en échec :', command, result?.error ?? result?.message);
    return result?.message ? GENERIC_FAILURE_MESSAGE : null;
  } catch (error: unknown) {
    console.error('[Core] ❌ Commande %s en échec :', command, error);
    return GENERIC_FAILURE_MESSAGE;
  }
}
