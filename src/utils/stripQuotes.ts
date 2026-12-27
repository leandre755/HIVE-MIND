/** Retire les espaces et une paire de guillemets englobants, fréquents dans les fichiers .env. */
export function stripQuotes(value: string): string {
  const trimmed = value.trim();
  const quote = trimmed[0];
  const isQuoted =
    trimmed.length > 1 && (quote === '"' || quote === "'") && trimmed.endsWith(quote);
  return isQuoted ? trimmed.slice(1, -1).trim() : trimmed;
}
