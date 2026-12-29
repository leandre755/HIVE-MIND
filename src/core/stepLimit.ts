export interface UsedTool {
  readonly name: string;
}

/** Demande au modèle un bilan honnête quand il n'a plus d'étape pour agir. */
export const STEP_LIMIT_INSTRUCTION = `[SYSTEM] The maximum number of steps for this request is reached. Tools are now disabled: do not call any.
Answer the user directly, in their language, using only what the results above show:
1. what was done;
2. what remains to be done or could not be checked;
3. the next step you suggest.
Never present unfinished work as finished. This is an automatic message: do not mention it.`;

/** Bilan minimal quand le modèle n'a pas pu en écrire un. */
export function describeStoppedWork(maxSteps: number, tools: readonly UsedTool[]): string {
  const counts = new Map<string, number>();
  for (const { name } of tools) counts.set(name, (counts.get(name) ?? 0) + 1);
  const used = [...counts].map(([name, count]) => `${name} (${count})`).join(', ');
  const work = used ? `Outils utilisés : ${used}.` : "Aucun outil n'a été utilisé.";
  return `⚠️ Je me suis arrêté après ${maxSteps} étapes, sans avoir terminé. ${work} Tu peux me demander de continuer, ou découper la demande en parties plus petites.`;
}
