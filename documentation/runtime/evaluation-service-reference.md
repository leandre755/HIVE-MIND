# Service d'Évaluation — Référence Technique

Le service entoure les appels aux modèles : suspension, masquage, contrôle de la réponse et audit. Il note aussi chaque agent toutes les heures. Il est éteint par défaut.

- **Fichiers sources :** `src/services/evaluation/`, `src/providers/layer1/responseDefects.ts`
- **Point d'entrée :** `ProviderRouter.chat()` appelle `evaluationInterceptor.run()`
- **Mise en service et retour arrière :** [guide pratique](./evaluation-service-howto.md)

## Modes

| Mode      | Reçu par le fournisseur | Audit         | Masquage impossible                  |
| :-------- | :---------------------- | :------------ | :----------------------------------- |
| `off`     | Original                | Aucun         | Sans objet                           |
| `observe` | Original                | Copie masquée | Appel effectué, contenu non conservé |
| `enforce` | Copie masquée           | Copie masquée | Appel refusé, `MASKING_FAILED`       |

La suspension d'un agent s'applique dans les trois modes.

## Réglages

Bloc `evaluation` de `config.json`, lu au démarrage :

| Clé                       | Valeur fournie                      | Description                                                                                      |
| :------------------------ | :---------------------------------- | :----------------------------------------------------------------------------------------------- |
| `mode`                    | `off`                               | Voir ci-dessus                                                                                   |
| `allowlist`               | `[]`                                | Valeurs exactes à ne jamais masquer                                                              |
| `secret_tools`            | `execute_bash_command`, `edit_file` | Outils qui reçoivent la vraie valeur d'un secret. Les outils d'envoi en sont exclus par le code. |
| `placeholder_ttl_days`    | `7`                                 | Conservation chiffrée d'une donnée après sa dernière utilisation                                 |
| `retention.content_days`  | `30`                                | Durée du contenu masqué                                                                          |
| `retention.metadata_days` | `365`                               | Durée des lignes d'appels et d'événements, au moins égale à `content_days`                       |

`reglages_generaux.chat_engine` (`models_config.json`) vaut `legacy` ou `smart`. Avec `smart`, une réponse vide, un outil inconnu ou des arguments JSON illisibles font essayer le modèle suivant ; si aucun ne fait mieux, la meilleure réponse écartée est servie. Avec `legacy`, ces défauts sont seulement enregistrés.

## Jetons

Une donnée devient `[[HM_TYPE_identifiant]]`, où `TYPE` vaut `SECRET`, `EMAIL`, `PHONE`, `IBAN`, `CARD` ou `JID`. Au retour, le système remet la valeur dans la réponse et dans les arguments d'outils. Un `SECRET` n'est remis qu'aux `secret_tools`, jamais dans une réponse. Sans `EVALUATION_HASH_KEY`, un jeton ne vaut que pour un appel.

## Tables

Définies dans la section 6 de `src/supabase/supabase_setup.sql`, accessibles à la clé secrète seulement.

| Table                          | Contenu                                                                   |
| :----------------------------- | :------------------------------------------------------------------------ |
| `evaluation_calls`             | Un appel : agent, modèle, durée, coût, masquages, défauts, contenu masqué |
| `evaluation_events`            | Résultat d'un outil, sans ses arguments                                   |
| `evaluation_scores`            | Note horaire d'un agent                                                   |
| `optimization_recommendations` | Améliorations proposées, jamais appliquées                                |
| `agent_blocks`                 | Suspensions approuvées                                                    |

`quality_issues` contient `empty_response`, `invalid_tool_json`, `unknown_tool`, `truncated`, `secret_leak`, `unresolved_placeholder` ou `masking_failed`.

## Tâches planifiées

| Tâche                 | Horaire                | Active | Effet                                                                          |
| :-------------------- | :--------------------- | :----- | :----------------------------------------------------------------------------- |
| `evaluationRetention` | 2 h 30                 | Oui    | Vide puis supprime les anciens audits                                          |
| `agentGovernance`     | Chaque heure, minute 5 | Oui    | Note les 24 dernières heures et demande une suspension si la note est critique |
| `agentOptimizer`      | 5 h 15                 | Non    | Rédige une recommandation par agent en anomalie, 5 appels payants au plus      |

## Seuils de notation

| Anomalie                              | Avertissement | Critique       |
| :------------------------------------ | :------------ | :------------- |
| `failure_rate`                        | 15 %          | 40 %           |
| `rejection_rate`                      | 10 %          | 30 %           |
| `tool_failure_rate`                   | 25 %          | 50 %           |
| `out_of_topology_tool`, `secret_leak` | —             | Dès le premier |

Un taux n'est calculé qu'à partir de 20 appels, ou de 20 exécutions d'outils. Une suspension dure 24 heures. L'agent `system` n'est jamais suspendu.

## Limites

- L'audio d'une session Gemini Live n'est pas masquable : la voix part telle quelle, même en `enforce`. Le reste de la session suit le mode : prompt système, arguments et résultats d'outils, suspension, et une ligne d'audit `speech` sans contenu.
- Gemini Live peut prononcer un jeton à voix haute : la consigne l'interdit, mais l'audio reçu n'est pas contrôlé.
- Les images et les fichiers audio ne sont pas analysés. Leur envoi, comme celui d'un texte à lire à voix haute, est audité sans contenu ni masquage.
- Un outil de `secret_tools` peut transmettre un secret ailleurs : gardez cette liste courte.
- Dans un groupe, tout membre peut réutiliser le jeton d'un secret visible.
- Un secret remis à un outil reste masqué jusqu'au redémarrage s'il compte au moins 8 caractères. Ensuite, un mot de passe sans format reconnaissable peut repartir en clair.
- L'audit garde 500 appels et 500 événements au plus en attente d'écriture. Au-delà, il perd des lignes et le signale dans le journal.
