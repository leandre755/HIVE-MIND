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

/** Faux pour une valeur vide ou un exemple à remplacer. */
export function isValidCredentialString(val: unknown): val is string {
  if (typeof val !== 'string') return false;
  const unquoted = stripQuotes(val);
  if (!unquoted) return false;
  // `your-first-key` et `YOUR_FIRST_KEY` sont le même exemple à remplacer.
  const upper = unquoted.toUpperCase().replace(/-/g, '_');
  if (
    unquoted.startsWith('${') ||
    upper === 'DUMMY' ||
    upper === 'PLACEHOLDER' ||
    upper === 'UNDEFINED' ||
    upper === 'NULL' ||
    upper.includes('SUPABASE_PROJECT_ID')
  ) {
    return false;
  }

  const isUrl =
    unquoted.startsWith('http://') ||
    unquoted.startsWith('https://') ||
    unquoted.startsWith('redis://') ||
    unquoted.startsWith('rediss://');

  if (isUrl) {
    if (
      upper.includes('VOTRE_PROJET') ||
      upper.includes('YOUR_PROJECT') ||
      upper.includes('VOTRE_HOTE') ||
      upper.includes('YOUR_HOST') ||
      upper.includes('VOTRE_SERVEUR') ||
      upper.includes('YOUR_SERVER') ||
      upper.includes('VOTRE_REDIS') ||
      upper.includes('YOUR_REDIS')
    ) {
      return false;
    }
  } else {
    if (
      upper.startsWith('VOTRE_') ||
      upper.startsWith('YOUR_') ||
      upper.includes('VOTRE_CLE') ||
      upper.includes('YOUR_KEY') ||
      upper.includes('VOTRE_TOKEN') ||
      upper.includes('YOUR_TOKEN') ||
      upper.includes('VOTRE_SECRET') ||
      upper.includes('YOUR_SECRET')
    ) {
      return false;
    }
  }

  return true;
}
