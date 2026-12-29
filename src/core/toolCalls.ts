const PARALLEL_TOOLS = new Set([
  'read_file',
  'list_directory',
  'grep_search',
  'get_file_skeleton',
  'get_function',
  'find_symbol_references',
  'spawn_sub_agent',
]);

/**
 * Découpe les appels en lots exécutés l'un après l'autre, dans l'ordre demandé par le modèle.
 * Seuls des lectures ou des sous-agents voisins partagent un lot : une lecture demandée après une écriture doit
 * voir le fichier modifié.
 */
export function groupToolCalls<T extends { function: { name: string } }>(toolCalls: T[]): T[][] {
  const batches: T[][] = [];
  let previousIsParallel = false;
  for (const call of toolCalls) {
    const isParallel = PARALLEL_TOOLS.has(call.function.name);
    const current = batches.at(-1);
    if (current && isParallel && previousIsParallel) current.push(call);
    else batches.push([call]);
    previousIsParallel = isParallel;
  }
  return batches;
}

const asText = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

/** Compte les réponses successives du modèle qui appellent un outil avec des arguments invalides. */
export class InvalidCallCounter {
  private readonly failures = new Map<string, number>();
  private readonly countedInResponse = new Set<string>();

  /** Plusieurs appels invalides dans une même réponse ne comptent qu'une fois. */
  startResponse(): void {
    this.countedInResponse.clear();
  }

  record(toolName: string): number {
    const previous = this.failures.get(toolName) ?? 0;
    if (this.countedInResponse.has(toolName)) return previous;
    this.countedInResponse.add(toolName);
    this.failures.set(toolName, previous + 1);
    return previous + 1;
  }

  reset(toolName: string): void {
    this.failures.delete(toolName);
  }
}

interface ToolOutcome {
  readonly status: 'success' | 'error';
  readonly reason: string | null;
}

/** Issue réelle d'un appel : la plupart des outils signalent un échec par `success: false`. */
export function toolOutcome(result: unknown): ToolOutcome {
  const { success, error, message, llmOutput } = (result ?? {}) as Record<string, unknown>;
  if (success !== false) return { status: 'success', reason: null };
  const reason = [error, message, llmOutput].map(asText).find((text) => text !== undefined);
  return { status: 'error', reason: reason ?? "L'outil a signalé un échec." };
}
