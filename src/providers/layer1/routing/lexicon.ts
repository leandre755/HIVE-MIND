import { normalizeText } from './textMatching.js';
import type { Theme } from './types.js';

function terms(list: string): readonly string[] {
  return list.split(',').map(normalizeText);
}

/** Accents, casse et pluriels en « s » sont ignorés, dans ces listes comme dans le texte. */
export const THEME_TERMS: ReadonlyMap<Theme, readonly string[]> = new Map([
  [
    'mathematiques',
    terms(`
    theoreme, theorem, equation, integrale, integral, derivee, derivative, matrice, matrix,
    algebre, algebra, geometrie, geometry, probabilite, probability, calcule, mathematique, math,
    recurrence
  `),
  ],
  [
    'coding',
    terms(`
    code, fonction, function, typescript, javascript, python, rust, java, sql, api, bug, debug,
    debugue, refactorise, refactor, compile, commit, repository, depot git, docker, module, stack
    trace, test unitaire, unit test, script
  `),
  ],
  [
    'physique_chimie',
    terms(`
    physique, physics, chimie, chemistry, molecule, thermodynamique, thermodynamics, quantique,
    quantum, reaction chimique, force gravitationnelle
  `),
  ],
  [
    'logique_formelle',
    terms(`
    syllogisme, syllogism, enigme, riddle, puzzle, logique formelle, formal logic, premisse,
    premise
  `),
  ],
  [
    'droit_legal',
    terms(`
    contrat, contract, juridique, legal, jurisprudence, rgpd, gdpr, clause, conformite,
    compliance, tribunal, code civil
  `),
  ],
  [
    'analyse_donnees',
    terms(`
    statistique, statistics, dataset, jeu de donnees, regression, correlation, ecart type,
    standard deviation, dataframe, csv
  `),
  ],
  [
    'medecine_sante',
    terms(`
    symptome, symptom, diagnostic medical, traitement, maladie, disease, posologie, dosage,
    medicament, patient, radiographie
  `),
  ],
  [
    'discussion',
    terms(`
    salut, bonjour, bonsoir, hello, hi, hey, coucou, merci, thanks, ca va, how are you, quoi de
    neuf
  `),
  ],
  [
    'redaction_creative',
    terms(`
    poeme, poem, roman, novel, histoire courte, short story, chanson, song, slogan, scenario,
    conte
  `),
  ],
  [
    'traduction',
    terms(`
    traduis, traduire, traduction, translate, translation
  `),
  ],
  [
    'recherche_factuelle',
    terms(`
    quelle est la capitale, qui est, who is, what is, quelle est la date, en quelle annee,
    definition de, c est quoi
  `),
  ],
  [
    'support_client',
    terms(`
    ma commande, my order, service client, customer support, garantie, mon abonnement, faq
  `),
  ],
  [
    'roleplay',
    terms(`
    joue le role, roleplay, fais semblant, pretend to be, incarne, act as
  `),
  ],
]);

/** Ordre de départage quand deux thèmes ont le même score : la rigueur d'abord. */
export const DELIBERATION_THEMES: ReadonlySet<Theme> = new Set<Theme>([
  'mathematiques',
  'coding',
  'physique_chimie',
  'logique_formelle',
  'droit_legal',
  'analyse_donnees',
  'medecine_sante',
]);

export const CHAT_THEMES: ReadonlySet<Theme> = new Set<Theme>([
  'discussion',
  'redaction_creative',
  'traduction',
  'recherche_factuelle',
  'support_client',
  'roleplay',
]);

export const REASONING_TERMS = terms(`
  compare, comparer, analyse, analyser, analyze, architecture, strategie, strategy, pourquoi, why,
  compromis, trade off, contradiction, diagnostique, diagnose, evalue, evaluate, optimise,
  optimize, justifie, demontre, prouve, prove, preuve, proof, cause racine, root cause
`);

export const CONSTRAINT_TERMS = terms(`
  doit, doivent, must, sans, without, uniquement, only, au moins, at least, at most,
  maximum, minimum, respecte, interdit, forbidden, selon, according to, concernant, sous
  contrainte, exactement, exactly, jamais, never, obligatoire
`);

export const TASK_TERMS = terms(`
  compare, identifie, identify, propose, explique, explain, analyse, analyze, ecris, write,
  corrige, fix, refactorise, refactor, modifie, modify, lance, run, teste, test, resume,
  summarize, traduis, translate, demontre, prove, discute, calcule, compute, cree, create,
  supprime, delete, deploie, deploy, commit, cherche, search, verifie, check, planifie, plan,
  redige, draft, conclus
`);

export const DEPENDENCY_TERMS = terms(`
  puis, then, ensuite, apres, after, avant de, before, depend, etape, step, phase,
  migration, a partir de, based on, en fonction de, si possible sinon, enfin, finally
`);

export const EXPERT_TERMS = terms(`
  architecture, concurrence, concurrency, distribue, distributed, cryptographie, cryptography,
  latence, latency, scalabilite, scalability, fiabilite, reliability, maintenabilite,
  maintainability, theoreme, theorem, recurrence, integrale, integral, jurisprudence,
  pharmacologie, pharmacology, thermodynamique, quantique, quantum, regression, compilateur,
  compiler, deadlock, idempotence
`);

/** Un horizon long exige soit une expression forte, soit deux indices faibles. */
export const STRONG_HORIZON_TERMS = terms(`
  recherche approfondie, deep research, plusieurs etapes, multi step, enquete, investigation,
  investigate, workflow, de bout en bout, end to end, jusqu a ce que, until, audit complet, full
  audit, de maniere autonome, autonomously
`);
export const WEAK_HORIZON_TERMS = terms(`
  recherche, research, debug, debugue, migre, migrate, surveille, monitor, corrige les erreurs,
  fix the errors, lance les, run the, commit
`);

/** Actions dont l'effet est financier : la criticité est haute quel que soit le contexte. */
export const FINANCIAL_ACTIONS = terms(`
  achete, acheter, buy, purchase, paie, payer, pay, rembourse, rembourser, refund, fais un
  virement, effectue un virement, transfer money, vends, sell
`);
export const DESTRUCTIVE_ACTIONS = terms(`
  supprime, supprimer, delete, drop, efface, effacer, ecrase, overwrite, purge, reinitialise,
  reset, revoque, revoke
`);
export const SENSITIVE_OBJECTS = terms(`
  production, prod, base de donnees, database, table, compte, account, utilisateur, user, serveur,
  server, sauvegarde, backup, branche, branch, cle, key
`);
export const SENSITIVE_DOMAINS = terms(`
  achat, paiement, payment, caisse, comptabilite, accounting, facture, invoice, virement, salaire,
  payroll, en production, in production
`);
export const OUTWARD_ACTIONS = terms(`
  envoie, envoyer, send, publie, publier, publish, deploie, deployer, deploy, modifie, modify,
  invite, planifie, schedule
`);
