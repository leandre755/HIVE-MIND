# Couche Transport & Smart Router — Normalisation et résilience IA

## Raisonnement de classification Diátaxis

Le lecteur cherche à comprendre comment HIVE-MIND communique avec plusieurs réseaux de messagerie sans dupliquer sa logique, et comment il évite les pannes de quota d'API de manière transparente. Il s'agit d'une **Explanation** : le « pourquoi » de la normalisation des transports et du routage multi-fournisseur.

---

## Context

Deux défis majeurs se posent à tout agent multi-canal :

1. **La diversité des protocoles** : WhatsApp (Baileys), Discord, Telegram et CLI ont chacun leurs propres API, structures de données et gestions des médias. Sans abstraction, tout changement de protocole impacte l'ensemble de la logique métier.
2. **La fiabilité des APIs LLM** : Les fournisseurs d'IA (Gemini, Groq, Anthropic, OpenRouter) imposent des limites de quota (RPM, TPM, RPD). Un système qui dépend d'un seul fournisseur s'arrête lors d'une panne ou d'un dépassement de quota.

HIVE-MIND résout ces deux problèmes avec deux composants complémentaires :

- Le **`TransportManager`** et son interface `TransportInterface` pour la normalisation des canaux.
- Le **`ProviderRouter`** (Smart Router) pour la rotation des clés et la cascade de modèles IA.

---

## How it works

### 1. Normalisation des transports

#### Le contrat `TransportInterface`

Le fichier `src/core/transport/interface.ts` définit le contrat minimal que tout adaptateur de transport doit respecter :

```typescript
interface TransportInterface {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  sendText(chatId: string, text: string, options?: SendOptions): Promise<void>;
  sendMedia(chatId: string, buffer: Buffer, mimeType: string, options?: SendOptions): Promise<void>;
  sendVoiceNote(chatId: string, buffer: Buffer, options?: SendOptions): Promise<void>;
  sendUniversalResponse(
    chatId: string,
    response: UniversalResponse,
    options?: SendOptions,
  ): Promise<void>;
  onMessage(callback: (msg: NormalizedMessage) => Promise<void>): void;
  downloadMedia(msg: NormalizedMessage): Promise<Buffer | null>;
  isAdmin(chatId: string, userId: string): Promise<boolean>;
  setPresence(chatId: string, presence: 'typing' | 'paused'): Promise<void>;
}
```

`sendUniversalResponse()` est la méthode clé : elle reçoit un objet `{ markdown, plainText, visual, data }` et chaque adaptateur est responsable de sa traduction selon les capacités du canal (WhatsApp ne supporte pas le Markdown riche, Discord gère les embeds, etc.).

La fonction `validateTransport()` vérifie dynamiquement à l'enregistrement que toutes ces méthodes sont implémentées, garantissant l'intégrité du contrat.

#### Le `TransportManager`

Le `TransportManager` (`src/core/transport/TransportManager.ts`) orchestre tous les transports actifs :

```mermaid
flowchart LR
    WA[Baileys/WhatsApp] --> TM[TransportManager]
    DC[Discord] --> TM
    TG[Telegram] --> TM
    CLI[CLI/TUI] --> TM
    TM -->|sourceChannel injection| CORE[BotCore]
    CORE -->|sendUniversalResponse + sourceChannel| TM
    TM -->|Route vers le bon adaptateur| WA
    TM -->|Route vers le bon adaptateur| DC
```

Mécanismes clés :

- **Routage par `sourceChannel`** : À la réception d'un message, l'attribut `sourceChannel` (ex. `'whatsapp'`, `'discord'`) est injecté dans le `NormalizedMessage`. À l'envoi, si `sourceChannel` est fourni ou vaut `'current'`, le gestionnaire route vers le transport d'origine.
- **Transports simulés** : Les canaux `'internal'` et `'system'` interceptent les pulsations autonomes et les tâches internes sans générer d'appels réseau externes.
- **Chargement dynamique TUI** : Si le processus tourne en mode TTY, `HiveTransport` (adaptateur CLI/Ink) est chargé dynamiquement et le serveur WebSocket `TuiServerTransport` (`src/core/transport/TuiServerTransport.ts`) est lancé pour communiquer avec l'interface Ink.

---

### 2. Le Smart Router (ProviderRouter)

Le `ProviderRouter` (`src/providers/index.ts`) est le composant responsable du routage de toutes les requêtes LLM.

```mermaid
flowchart TD
    REQ[Requête LLM - catégorie + messages] --> QM[QuotaManager: clés disponibles ?]
    QM -- Aucune clé disponible --> NEXT[Famille suivante]
    QM -- Clé disponible --> AD[Adaptateur du fournisseur]
    AD -- Erreur 429 --> ROTATE[recordQuotaExceeded + rotation de clé]
    ROTATE --> AD
    AD -- Succès --> FINOPS[FinOps: calcul du coût]
    FINOPS --> KKT{Lambda KKT > 0.05 ?}
    KKT -- Oui --> THROTTLE[Réduction de max_tokens]
    KKT -- Non --> RESP[Réponse renvoyée au Core]
    THROTTLE --> RESP
```

#### Résolution et rotation des clés API

Le `EnvResolver` (`src/services/envResolver.ts`) détecte les clés numérotées dans l'environnement (ex. `GEMINI_KEY`, `GEMINI_KEY_1`, `GEMINI_KEY_2`... jusqu'à 7 clés par fournisseur). Pour Hugging Face, `HF_TOKEN` est lu après `HUGGINGFACE_KEY`.

Une seule clé, de n'importe quel fournisseur de texte, suffit au démarrage. Sans aucune clé, le bot s'arrête et le dit dans le terminal. Une clé qui échoue pendant l'inférence laisse sa cause dans le terminal : la conversation reçoit seulement « Oups, j'ai bugué ». WhatsApp est le canal de production, et un client n'a pas à lire un détail de configuration.

**Évitement proactif des 429** : Avant chaque appel, `getAvailableKeyForModel()` interroge le `QuotaManager` (`src/services/quotaManager.ts`). Si toutes les clés d'un modèle ont dépassé les seuils de RPM (marge 20 %), TPM (marge 10 %) ou RPD (marge 5 %), le modèle est proactivement ignoré.

**Bascule réactive** : Si malgré tout une erreur 429 survient, le routeur :

1. Extrait le `Retry-After` suggéré par le fournisseur.
2. Appelle `quotaManager.recordQuotaExceeded()` pour bloquer la clé concernée.
3. Bascule sur la clé suivante via une boucle interne (`while attempt < maxKeyAttempts`).
4. Tout cela de manière transparente pour l'utilisateur.

#### Sélection et cascade de modèles

La configuration des cascades et recettes de modèles est résolue dynamiquement par le `ConfigPathResolver` (`src/config/ConfigPathResolver.ts`) à travers deux circuits de recettes distincts :

- **Fichiers cibles et distinction des flux d'exécution** :
  1. `models_config.json` (`reglages_generaux.service_recipes` et `chat_recipes`) : **Seul circuit actif pour le démon au runtime**.
     - **Planification ordinaire vs Recette de correction** : La planification normale (`plan()`) et la révision de plan (`_replan()`) dans le `Planner` effectuent des appels de chat standards via `providerRouter.chat()` gouvernés par les cascades de `chat_recipes` (ex. `AGENTIC` ou route par défaut). La recette de service `PLANNER` définie sous `reglages_generaux.service_recipes` est invoquée par `_requestSelfCorrection()` lors d'une nouvelle tentative après un échec de validation des arguments ou d'exécution d'un outil. Modifier cette recette n'influence donc pas les plans normaux, mais peut modifier l'auto-correction après ces échecs.
     - **Autres recettes de service du Core** : Les composants internes comme le `Sentinel` (`SAFETY_SENTINEL`), le `Critic` (`CRITIC`), l'`ActionEvaluator` (`ACTION_EVALUATOR`) et le `DreamService` (`DREAM_SERVICE`) transitent par `providerRouter.callServiceRecipe()`, qui lit exclusivement dans `models_config.json.reglages_generaux.service_recipes`.
  2. `services_config.json` : Définit le catalogue de recettes pour l'API programmatique `SmartLayer.execute()` et le `ServiceRegistry` (recettes embarquées disponibles : `EXECUTOR`, `CRITIC`, `OBSERVER`, `PLANNER`, `DREAM_SERVICE`, `SAFETY_SENTINEL` ; note : `CODING` est une catégorie de chat dans `chat_recipes`, et non une recette de service). Aucun flux en production n'invoque actuellement `SmartLayer.execute()`. Modifier ces recettes dans `services_config.json` n'a aucun effet sur les exécutions du démon.
- **Hiérarchie de découverte** : Surcharges d'environnement (`HIVE_CONFIG_MODELS_CONFIG_JSON`, `HIVE_CONFIG_SERVICES_CONFIG_JSON`, `HIVE_CONFIG_DIR`) $\to$ Configuration projet (`./config/`) sanctuarisée par l'opt-in `HIVE_TRUST_PROJECT_CONFIG=1` $\to$ Configuration utilisateur globale (`~/.hivemind/config/`) $\to$ Repli hérité avec warning $\to$ Templates embarqués par défaut (`src/config/defaults/`).

Exemple d'extrait de configuration de cascades (`models_config.json`) :

```json
{
  "chat_recipes": {
    "AGENTIC": {
      "primary": "gemini-2.5-flash",
      "fallback": "groq/llama-3.3-70b-versatile",
      "fallback_2": "openrouter/anthropic/claude-3.5-sonnet"
    },
    "SAFETY_SENTINEL": {
      "primary": "gemini-2.0-flash-lite",
      "fallback": "groq/llama-3.1-8b-instant"
    }
  }
}
```

La résolution suit trois niveaux :

1. **Sticky Session** : Si un modèle ou une famille est forcé dans le contexte (ex. via `forcedModel`), le routeur se limite à ce choix.
2. **Disponibilité / Santé** : Les familles saines (sans cooldown actif) avec au moins une clé valide sont sélectionnées.
3. **Cascade primaire → fallback** : Les modèles sont tentés séquentiellement selon la recette configurée.

#### Protections de fiabilité

- **Circuit Breaker par famille** : Après des échecs répétés, une famille IA (ex. `groq`) entre en cooldown progressif (1 min → 5 min → 15 min max). Tout succès réinitialise le circuit.
- **Reliability Scoring par modèle** : Les pénalités s'accumulent sur les modèles subissant des erreurs fonctionnelles (parsing, timeout) et décroissent selon une demi-vie de 30 minutes. `_sortModelsByReliability()` classe les candidats en conséquence.
- **KKT Throttling** : Si le multiplicateur lagrangien $\lambda = (\text{coût} / \text{budget})^4 > 0.05$ (jour ou mois, le plus entamé des deux), le routeur réduit proportionnellement `max_tokens` : $\text{max\_tokens} \times (1 - \lambda)$. Si $\lambda > 0.8$, des directives d'urgence `<kkt_emergency>` sont injectées dans le prompt système via `src/core/context/TieredContextLoader.ts`.

---

## Why it is this way

- **`TransportInterface` uniforme** : Isoler l'agent du protocole de communication permet de remplacer une bibliothèque sous-jacente (ex. en cas de changement d'API WhatsApp) sans toucher à la logique métier.
- **Absence de classification LLM en entrée du router** : Une étape de classification sémantique par LLM introduirait 300 à 800 ms de latence et un surcoût de facturation à chaque requête. Les catégories explicites (`AGENTIC`, `CODING`, `REASONING`, `SAFETY_SENTINEL`) sont transmises directement par le code appelant.
- **Rotation de clés vs multi-instances** : Une seule instance Node.js partage son pool de clés et son état de quota. Des instances séparées ne pourraient pas coordonner l'utilisation des clés sans un service de coordination externe coûteux.
- **KKT Lagrangien** : L'exposant 4 dans la formule $\lambda$ crée une restriction non linéaire : l'agent est peu contraint jusqu'à ~70 % du budget, puis la restriction s'accélère rapidement pour éviter le dépassement brutal.

---

## Alternatives and tradeoffs

| Approche                                           | Forces                                                   | Compromis                                                     |
| :------------------------------------------------- | :------------------------------------------------------- | :------------------------------------------------------------ |
| **TransportInterface + TransportManager (choisi)** | Découplage total, ajout de canal sans impact sur le core | Interface à maintenir pour chaque adaptateur                  |
| **Implémentation directe par canal**               | Simplicité initiale                                      | Duplication de code, modifications risquées                   |
| **Couplage direct à un seul LLM**                  | Latence minimale, débogage direct                        | Arrêt total en cas de panne fournisseur                       |
| **Smart Router en cascade (choisi)**               | Continuité de service, multi-fournisseur                 | Variations possibles de qualité entre modèles                 |
| **Multi-instances par fournisseur**                | Isolation complète par fournisseur                       | Synchronisation d'état Redis requise, coût opérationnel élevé |

---

## Further reading

- `src/core/transport/interface.ts` — Contrat `TransportInterface`
- `src/core/transport/TransportManager.ts` — Routage et normalisation des canaux
- `src/core/transport/TuiServerTransport.ts` — Serveur WebSocket pour la TUI
- `src/providers/index.ts` — Smart Router (ProviderRouter)
- `src/services/quotaManager.ts` — Gestion des quotas de clés API
- `src/services/envResolver.ts` — Résolution des clés numérotées
