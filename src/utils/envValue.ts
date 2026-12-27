/** Retire les espaces et une paire de guillemets englobants, fréquents dans les fichiers .env. */
export function stripQuotes(value: string): string {
  const trimmed = value.trim();
  const quote = trimmed[0];
  const isQuoted =
    trimmed.length > 1 && (quote === '"' || quote === "'") && trimmed.endsWith(quote);
  return isQuoted ? trimmed.slice(1, -1).trim() : trimmed;
}

/** Si la valeur est le nom d'une variable d'environnement, renvoie son contenu (undefined si vide). */
export function resolveEnvReference(value?: string): string | undefined {
  const unquoted = stripQuotes(value ?? '');
  const resolved = Object.hasOwn(process.env, unquoted)
    ? stripQuotes(String(Reflect.get(process.env, unquoted)))
    : unquoted;
  return resolved || undefined;
}
