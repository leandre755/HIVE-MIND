interface ErrorFields {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  details?: unknown;
  issues?: unknown;
  path?: unknown;
  status?: unknown;
  cause?: unknown;
}

const MAX_CAUSE_DEPTH = 5;
const STACK_LINE = /^\s+at /;
const REFUSED_KEY = 'La clé est refusée par le service. Vérifiez-la dans votre fichier .env.';
const LIMIT_REACHED = 'La limite du service est atteinte. Réessayez plus tard ou changez de clé.';

/** Du plus précis au plus général : la première règle qui correspond l'emporte. */
const KNOWN_FAILURES: readonly { pattern: RegExp; explanation: string }[] = [
  {
    pattern: /\bENOSPC\b|no space left on device/i,
    explanation: "Le disque est plein. Libérez de l'espace, puis relancez.",
  },
  {
    pattern: /\bPGRST205\b|\b42P01\b|Could not find the table/i,
    explanation:
      'Une table manque dans la base Supabase. Exécutez src/supabase/supabase_setup.sql.',
  },
  {
    // La base ou l'API ne connaît pas une colonne ajoutée depuis.
    pattern: /\bPGRST204\b|\b42703\b/,
    explanation:
      'Une colonne manque dans la base Supabase. Rejouez src/supabase/supabase_setup.sql.',
  },
  {
    pattern: /invalid[ _]api[ _]key|incorrect api key|\bPGRST30[1-3]\b|API key not valid/i,
    explanation: REFUSED_KEY,
  },
  {
    pattern:
      /insufficient_quota|rate limit (exceeded|reached)|too many requests|RESOURCE_EXHAUSTED/i,
    explanation: LIMIT_REACHED,
  },
  {
    pattern:
      /ERR_SSL_|ERR_TLS_|SELF_SIGNED_CERT|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY|unable to verify the first certificate|self-signed certificate/i,
    explanation:
      "La connexion sécurisée a échoué. Vérifiez l'adresse (http ou https), l'heure de l'ordinateur et le proxy ou l'antivirus.",
  },
  {
    pattern: /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT)\b/,
    explanation:
      "Le service est injoignable. Vérifiez son adresse, qu'il est démarré et votre connexion.",
  },
  {
    pattern: /\b(ECONNRESET|UND_ERR_SOCKET)\b/,
    explanation: 'Le service a coupé la connexion. Réessayez dans un instant.',
  },
  {
    pattern: /fetch failed/,
    explanation: "La requête vers le service n'a pas abouti. Vérifiez son adresse.",
  },
];

/** `HIVE_DEBUG=1` ou `DEBUG=true` : erreurs brutes, avec leur pile d'appels. */
export function isErrorDebugEnabled(): boolean {
  return process.env.HIVE_DEBUG === '1' || process.env.DEBUG === 'true';
}

function asFields(value: unknown): ErrorFields | undefined {
  return typeof value === 'object' && value !== null ? value : undefined;
}

/** Message d'origine d'une erreur, y compris les objets simples renvoyés par Supabase. */
export function extractErrorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  const fields = asFields(error);
  if (!fields) return error === undefined || error === null ? 'Unknown error' : String(error);
  // Une connexion refusée sur plusieurs adresses donne une erreur au message vide, mais avec un code.
  const text = [fields.message, fields.code].find(
    (value): value is string => typeof value === 'string' && value !== '',
  );
  return text ?? (error instanceof Error ? error.name : 'Unknown error');
}

function withoutStack(text: string): string {
  return text
    .split('\n')
    .filter((line) => !STACK_LINE.test(line))
    .join('\n');
}

function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current && chain.length < MAX_CAUSE_DEPTH && !chain.includes(current)) {
    chain.push(current);
    current = asFields(current)?.cause;
  }
  return chain;
}

function searchableText(chain: unknown[]): string {
  return chain
    .flatMap((error) => {
      const fields = asFields(error);
      return fields ? [fields.code, fields.message, fields.details] : [error];
    })
    .filter((part) => typeof part === 'string')
    .join('\n');
}

/** Ce que l'explication ne dit pas : l'adresse, la table ou l'opération en cause. */
function originalDetail(chain: unknown[]): string {
  const messages = chain.flatMap((error) => {
    const details = asFields(error)?.details;
    // Supabase range la cause réseau dans le texte de `details`.
    const nested = typeof details === 'string' ? /Caused by: (.+)/.exec(details)?.[1] : undefined;
    return [withoutStack(extractErrorMessage(error)).trim(), nested ?? ''];
  });
  const specific = messages.filter((text) => text && !/^(TypeError: )?fetch failed$/.test(text));
  return [...new Set(specific)].join(' ← ');
}

function explainStatus(chain: unknown[]): string | undefined {
  const statuses = chain.map((error) => asFields(error)?.status);
  if (statuses.includes(401)) return REFUSED_KEY;
  if (statuses.includes(429)) return LIMIT_REACHED;
  return undefined;
}

function explainFileError({ code, path }: ErrorFields): string | undefined {
  if (typeof path !== 'string') return undefined;
  if (code === 'ENOENT') return `Fichier ou programme introuvable : ${path}`;
  if (code === 'EACCES' || code === 'EPERM') return `Accès refusé : ${path}`;
  return undefined;
}

/** Zod met dans `message` un tableau JSON illisible : on n'en garde que champ et problème. */
function explainInvalidSettings({ name, issues }: ErrorFields): string | undefined {
  if (name !== 'ZodError' || !Array.isArray(issues)) return undefined;
  const problems = (issues as { path?: unknown[]; message?: string }[]).map(
    ({ path = [], message }) => `${path.join('.') || 'racine'} (${message})`,
  );
  return `Réglages invalides : ${problems.join(', ')}`;
}

function alreadyExplained(text: string): boolean {
  return KNOWN_FAILURES.some(({ explanation }) => text.startsWith(explanation));
}

/** Explication destinée à une personne. Une erreur inconnue garde son message, sans pile d'appels. */
export function describeError(error: unknown): string {
  if (typeof error === 'string' && alreadyExplained(error)) return error;
  const chain = causeChain(error);
  const fields = asFields(error) ?? {};
  const exact = explainInvalidSettings(fields) ?? explainFileError(fields);
  if (exact) return exact;

  const text = searchableText(chain);
  // Le message de JSON.parse cite un extrait du texte lu, qui peut contenir une clé.
  if (text.includes('is not valid JSON')) return 'Le contenu JSON est mal écrit.';
  const explanation =
    KNOWN_FAILURES.find(({ pattern }) => pattern.test(text))?.explanation ?? explainStatus(chain);
  if (!explanation) return withoutStack(extractErrorMessage(error));
  const detail = originalDetail(chain);
  return detail ? `${explanation} [${detail}]` : explanation;
}
