# Comment Activer, Surveiller et Arrêter le Service d'Évaluation

Ce guide met en service le masquage des données sensibles, l'audit des appels aux modèles et la notation des agents, puis montre comment revenir en arrière. Les réglages, les tables et les seuils sont dans la [référence](./evaluation-service-reference.md).

## Prérequis

- Un projet Supabase configuré et sa clé secrète (`sb_secret_...`)
- Redis, pour que les données masquées restent utilisables après un redémarrage
- L'accès à `~/.hivemind/.env` et à `~/.hivemind/config/`

## Étapes

### 1. Mettre la base à jour

Exécutez [`src/supabase/supabase_setup.sql`](../../src/supabase/supabase_setup.sql) dans l'éditeur SQL de Supabase. Le script peut être rejoué sur une base existante.

### 2. Renseigner l'environnement

Dans `~/.hivemind/.env` :

```bash
SUPABASE_KEY=sb_secret_...
# Résultat de : openssl rand -hex 32
EVALUATION_HASH_KEY=...
# Conversation où un super-utilisateur approuve les suspensions
SECURITY_HUB_ID=...
```

Conservez `EVALUATION_HASH_KEY` : la changer rend illisibles les données déjà masquées.

### 3. Copier la configuration

Un fichier personnel remplace entièrement celui du dépôt. `-n` garde vos fichiers existants :

```bash
mkdir -p ~/.hivemind/config
cp -n src/config/defaults/{config,models_config,scheduler}.json ~/.hivemind/config/
```

Si un fichier existait déjà, ajoutez-y depuis `src/config/defaults/` le bloc `evaluation` (`config.json`) et les tâches `evaluationRetention`, `agentGovernance` et `agentOptimizer` (`scheduler.json`).

### 4. Observer

Dans `config.json`, passez `evaluation.mode` à `observe`. Dans `models_config.json`, passez `reglages_generaux.chat_engine` à `smart` pour qu'une réponse inutilisable soit rejetée. Redémarrez, puis cherchez cette ligne :

```text
[Audit] Actif en mode observe.
```

`[Audit] Désactivé : …` donne la cause : clé sans accès, table absente ou script SQL ancien.

### 5. Contrôler les résultats

Après une semaine, exécutez dans l'éditeur SQL :

```sql
-- Appels par agent
SELECT agent_id, status, count(*) AS calls, round(avg(latency_ms)) AS avg_ms, sum(cost_usd) AS usd
  FROM evaluation_calls
 WHERE kind = 'chat' AND created_at > now() - interval '7 days'
 GROUP BY agent_id, status ORDER BY calls DESC;

-- Défauts des réponses, échecs de masquage compris
SELECT issue, count(*)
  FROM evaluation_calls, unnest(quality_issues) AS issue
 WHERE created_at > now() - interval '7 days'
 GROUP BY issue ORDER BY count(*) DESC;

-- Données masquées par type
SELECT r.key AS data_type, sum(r.value::int) AS masked
  FROM evaluation_calls, jsonb_each_text(redactions) AS r
 WHERE created_at > now() - interval '7 days'
 GROUP BY r.key;

-- Dernières anomalies
SELECT agent_id, window_end, severity, score, anomalies
  FROM evaluation_scores WHERE severity <> 'ok'
 ORDER BY window_end DESC LIMIT 20;
```

Ajoutez à `evaluation.allowlist` les valeurs publiques masquées à tort, comme une adresse de support.

### 6. Masquer pour de bon

Quand `masking_failed` n'apparaît plus, passez `evaluation.mode` à `enforce` et redémarrez. Un message impossible à masquer fait alors échouer l'appel avec `MASKING_FAILED`.

## Cas particuliers

### Répondre à une demande de suspension

Dans le salon de sécurité, un super-utilisateur répond `.approve <numéro>` ou `.reject <numéro>`. Sans réponse en 10 minutes, la demande part au propriétaire, s'il est configuré ; 10 minutes plus tard, elle est refusée.

### Lever une suspension avant 24 heures

```sql
UPDATE agent_blocks SET lifted_at = now()
 WHERE agent_id = 'identifiant-de-agent' AND lifted_at IS NULL;
```

L'état est relu au plus toutes les 30 secondes, lors d'un appel. L'appel qui déclenche cette lecture peut encore être refusé.

### Traiter une recommandation

Lisez `optimization_recommendations`, puis passez `status` à `accepted`, `rejected` ou `applied`. Tant qu'elle reste `proposed`, l'agent n'en reçoit pas d'autre.

### Ne pas envoyer la voix à Gemini Live

Dans `models_config.json`, passez `reglages_generaux.audio_strategy.prefer_native` à `false` : l'audio part au service de transcription, puis le texte suit le chemin masqué.

## Retour arrière

Chaque ligne s'applique seule, après un redémarrage. Aucune ne supprime de données.

| Problème                          | Réglage                                | Effet                                                                                                             |
| :-------------------------------- | :------------------------------------- | :---------------------------------------------------------------------------------------------------------------- |
| Le masquage gêne les réponses     | `evaluation.mode: observe`             | Le fournisseur reçoit de nouveau l'original. Un jeton de secret déjà écrit dans l'historique n'est plus remplacé. |
| L'audit pose problème             | `evaluation.mode: off`                 | Plus de masquage, d'audit ni de contrôle des réponses                                                             |
| Le routage pose problème          | `chat_engine: legacy`                  | Retour à la cascade précédente                                                                                    |
| Les demandes de suspension gênent | `enabled: false` sur `agentGovernance` | Plus de note ni de demande                                                                                        |

`evaluation.mode: off` ne lève pas une suspension en cours : utilisez la requête ci-dessus.

## Vérification

Après un retour à `off`, la ligne `[Audit] Actif` a disparu du démarrage et cette requête ne progresse plus :

```sql
SELECT max(created_at) FROM evaluation_calls;
```
