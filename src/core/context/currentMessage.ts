// Le message en cours est rangé en mémoire de travail avant que le contexte y soit relu, et la
// demande au modèle l'ajoute ensuite avec ses images : sans ces deux fonctions, il part deux fois.

/** Un message tel que la mémoire de travail l'a rangé. */
export interface MemoryEntry {
  readonly role: string;
  readonly content: string;
  readonly timestamp?: number;
}

export type RequestContent = string | Record<string, unknown>[];

/**
 * Retire des messages relus celui qui vient d'être rangé, et lui seul. Il n'est pas forcément le
 * dernier : un autre message de la conversation a pu arriver entre-temps.
 */
export function withoutRecordedMessage<T extends MemoryEntry>(
  messages: T[],
  recorded?: MemoryEntry | null,
): T[] {
  if (!recorded) return messages;
  const position = messages
    .map(
      ({ role, content, timestamp }) =>
        role === recorded.role && content === recorded.content && timestamp === recorded.timestamp,
    )
    .lastIndexOf(true);
  return messages.filter((_, index) => index !== position);
}

/**
 * En groupe, la mémoire de travail range le nom de qui parle devant son texte : la demande envoyée
 * au modèle garde ce préfixe.
 */
export function withSpeakerLabel(
  request: RequestContent,
  text: string,
  recorded?: MemoryEntry | null,
): RequestContent {
  const label = recorded ? recorded.content.slice(0, recorded.content.length - text.length) : '';
  if (!label) return request;
  if (typeof request === 'string') return label + request;
  return request.map((block) =>
    block.type === 'text' ? { ...block, text: label + String(block.text) } : block,
  );
}
