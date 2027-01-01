# Référence technique des agents Code Buddy

Consulter la section concernée lorsqu’une tâche touche ce sous-système. Les consignes communes de travail figurent dans le [guide du dépôt](../CLAUDE.md).

## Agent et fournisseurs

Code Buddy 2 réunit l’agent terminal, la flotte multi-IA et l’interface Electron Cowork. La version de travail fait foi dans le [manifeste](../package.json). La [prise en main](getting-started.md), la [flotte](fleet-guide.md) et le [journal des versions](../CHANGELOG.md) décrivent leur utilisation et leur historique.

Le terminal React/Ink (`src/ui/components/ChatInterface.tsx`) transmet le message à `CodeBuddyAgent`, qui appelle le modèle, fait confirmer et exécuter les outils, puis renvoie les résultats au modèle. La limite habituelle est de 50 tours d’outils, 400 en YOLO. `src/index.ts` charge les commandes Commander à la demande et prend en charge `--profile`. `executePlan()` se trouve dans `src/agent/codebuddy-agent.ts`. Le getter de mémoire hérité de `BaseAgent` illustre le chargement paresseux. Utiliser `PERF_TIMING=true` pour mesurer le démarrage.

| Composant sous `src/agent/facades/` | Responsabilité |
| --- | --- |
| AgentContextFacade | Décompte des jetons, compression par ContextManagerV2, rappel mémoire |
| SessionFacade | Sauvegarde et chargement des sessions, checkpoints et retour arrière |
| ModelRoutingFacade | Choix du modèle, coût et usage |
| InfrastructureFacade | Serveurs MCP, sandbox, hooks et plugins |
| MessageHistoryManager | Conservation, troncature et export de l’historique |

Le catalogue des fournisseurs (`src/providers/provider-catalog.ts`) et les schémas d’outils (`getBuiltinToolNames()` dans `src/codebuddy/tools.ts`) sont des déclarations. Pour les inventorier, exécuter `npx tsx scripts/generate-catalog.ts --json` et filtrer `entries` par `family`. La configuration et la sélection déterminent les outils effectivement disponibles.

Le constructeur de `src/codebuddy/client.ts` choisit une stratégie initiale dans `src/codebuddy/providers/` suivant la configuration. Pour ajouter un transport, implémenter le contrat de `provider-interface.ts` et brancher sa sélection dans le client.

| Stratégie | Usage |
| --- | --- |
| ClaudeCliProvider | Conversation sur abonnement par la commande officielle `claude -p`, sans outils |
| AnthropicMessagesProvider | API Messages native d’Anthropic |
| GeminiNativeProvider | API Gemini directe sur `generativelanguage.googleapis.com` |
| ChatGptResponsesProvider | OAuth ChatGPT et backend Codex Responses |
| GeminiCliProvider | Sous-processus local `gemini`, chemin configurable par `GEMINI_CLI_PATH` |
| AgyCliProvider | Sous-processus Antigravity, `AGY_CLI_PATH` ou `agy` sur le PATH |
| OpenAICompatProvider | Transport compatible OpenAI pour les autres cas |

La limite de sortie du client privilégie la surcharge explicite `CODEBUDDY_MAX_TOKENS`, puis `getModelToolConfig(model).maxOutputTokens`, puis le défaut du client. Conserver les adaptations Anthropic dans les chemins `chat()` et `chatStream()` du transport compatible OpenAI. Ce dernier utilise `injectAnthropicCacheBreakpoints` et `injectJsonSystemPromptForAnthropic` de `provider-openai-compat-hooks.ts`.

## Boucle et contexte

Les voies séquentielle et streaming partagent le générateur `runTurnLoop` dans `src/agent/execution/agent-executor.ts` depuis leur fusion d’avril 2026. `processUserMessageStream` relaie les événements via `runMeasuredTurn`. `processUserMessage` collecte les nouvelles entrées d’historique, y matérialise les questions `ask_user` et laisse de côté les événements de progression (`tool_stream`, `token_count`, `reasoning`, `steer`).

- `context-pipeline.ts` prépare les messages et insère, selon le tour et les sources autorisées, les blocs de leçons et de tâches (`<context type="lessons">`, `<context type="todo">`). Le suivi des tâches rejoint le contexte après les leçons. Le signal `__SESSIONS_YIELD__` est traité avec `yield-coordinator.ts`.
- `src/context/context-manager-v2.ts` combine fenêtre glissante et résumés avec un budget issu de `getModelToolConfig(model).contextWindow`. La préparation appelle au besoin `repairToolCallPairs` de `src/context/transcript-repair.ts` pour supprimer un résultat orphelin ou rétablir un résultat manquant. Une compaction en cours d’exécution doit laisser arriver les vrais résultats des outils en vol.
- `PluginContext.registerContextEngine()` enregistre un pipeline de contexte. L’option `ownsCompaction` délègue la compaction au plugin. Le gestionnaire refuse cette option à un plugin qui n’a pas reçu la confiance.
- L’assainisseur `src/utils/output-sanitizer.ts` traite les marqueurs de fuite du modèle (blocs de pensée, délimiteurs de rôles, résidus GLM/DeepSeek et caractères invisibles). Les tests portent sur la sortie assainie. Conserver cette étape dans l’exécuteur et `src/agent/message-processor.ts`.
- Le pipeline appelle les middlewares par priorité croissante. Les douze priorités figurent dans le tableau ci-dessous. Le seuil de pause de session (`CODEBUDDY_SESSION_PAUSE_HOURS`) vaut 12 h par défaut. Le guidage de raisonnement insère `<reasoning_guidance>` pour les requêtes complexes. Le rappel de vérification surveille notamment trois fichiers modifiés sans vérification. Le contrôle visuel concerne les documents Office enregistrés sous Windows. La porte qualité utilise `ThreadTaskRunner` et la délégation dans `src/agent/delegation/`. Au début d’une tâche, `MiddlewarePipeline.resetForNewTask()` réarme les compteurs et rappels uniques. Les profils qui demandent l’observation activent `enableAutoObservation()`.

| Priorité | Middleware | Intervention |
| ---: | --- | --- |
| 10 | TurnLimitMiddleware | Tours disponibles |
| 20 | CostLimitMiddleware | Budget de session |
| 30 | ContextWarningMiddleware | Fenêtre restante |
| 35 | SessionDurationMiddleware | Pause et instantané après la durée configurée |
| 42 | ReasoningMiddleware | Guidage des requêtes complexes |
| 45 | WorkflowGuardMiddleware | Proposition de plan initial |
| 50 | AutoObservationMiddleware | Observations du profil |
| 150 | AutoRepairMiddleware | Localisation et réparation d’erreur |
| 155 | VerificationEnforcementMiddleware | Rappel de vérification après modifications |
| 156 | VisualValidationMiddleware | Vérification visuelle Office sous Windows |
| 157 | PlanCompletionAuditMiddleware | Relecture des tâches ouvertes de PLAN.md |
| 200 | QualityGateMiddleware | Délégation CodeGuardian et SecurityReview |

- Historique du pipeline. Les fabriques `LearningFirstMiddleware` et `ToolFilterMiddleware`, jamais raccordées, ont été retirées en juillet 2026. Les corrections et leçons passent par la consolidation de mémoire (`MEMORY_SIGNALS`) et l’auto-amélioration. La restriction des outils en plan et la gestion des échecs relèvent notamment d’`OperatingModeManager` et d’`AutoRepairMiddleware`.
- Le garde `src/agent/execution/tool-loop-guard.ts` appartient à la tâche. Dans la configuration par défaut, cinq résultats identiques pour le même outil et les mêmes arguments canoniques, ou un cycle répété de deux ou trois outils, déclenchent une instruction de contexte et `agent:loop_detected`. Trois observations de boucle de plus arrêtent le tour (`loop_guard_stopped`). Un échec exact a ses propres seuils (avertissement à deux, arrêt à trois). Le résultat qui change est un progrès pour le contrôle de stagnation. Les outils marqués `repeatSafe`, dont `process` et `gpu_media_job`, sont exemptés. YOLO conserve le garde. `wireDomainEventBridge` relie l’événement à la perception `agent/loop_detected` et à la règle `agent-loop-alert`. L’ancien `loop-detection-service.ts`, fondé sur outil et arguments seuls, n’est pas branché à cette boucle.
- `ConfirmationService` centralise les décisions. Conserver les refus fermes du mode de permission, du moteur de politique et des règles déclaratives avant les autorisations durables ou de session. Quand une décision humaine reste nécessaire, elle passe par les canaux de confirmation disponibles.

Le raisonnement fournisseur utilise `src/agent/extended-thinking.ts` (niveaux off, minimal, low, medium, high, xhigh et budgets `budget_tokens` sur les chemins compatibles). Le module `src/agent/thinking/` a ses propres profondeurs. Le raisonnement ToT/MCTS utilise `src/agent/reasoning/reasoning-facade.ts`, les modes shallow, medium, deep, exhaustive, la commande `/think` et l’outil `reason`. La valeur MCTSr d’une action vaut la demi-somme du minimum et de la moyenne de ses récompenses.

### Outils, édition et instructions

Un outil sous `src/tools/` renvoie une `Promise<ToolResult>` (succès, sortie ou erreur). Ajouter son schéma aux définitions rassemblées par `src/codebuddy/tools.ts` et son adaptateur à la bonne fabrique de `src/tools/registry/`. `CodeBuddyAgent.executeTool()` délègue à `ToolHandler`, qui distribue via le registre formel. Les alias comme `shell_exec`, `file_read` et `browser_search` se trouvent dans `tool-aliases.ts`. La sélection RAG choisit des outils selon la requête, avec similarité vectorielle et mise en cache après le premier tour. La recherche BM25 de `tool_search` exploite notamment les mots-clés et priorités de `src/tools/metadata.ts`. Les aperçus de profils Cowork importent aussi ce catalogue côté navigateur. Garder les imports Node et le logger dans la résolution des effets (`src/tools/tool-effect.ts`). Un test de bundle Vite protège cette frontière.

Pour la recherche de texte, `include_pattern` et `exclude_pattern` acceptent des motifs séparés par des virgules. Écrire `dist/,build/` pour deux dossiers et `dir\,1/b.js` pour un chemin avec une virgule. Les virgules dans les accolades et les classes de caractères restent internes au motif.

Sous Windows, une inclusion ambiguë comme `a\,*.js` reste un seul motif pour éviter d’étendre la recherche à tous les fichiers JavaScript. Les exclusions de dossiers simples comme `dist\,build/` et les listes historiques de trois noms simples ou plus comme `a\,b\,c` gardent le sens de liste. Sous POSIX, `\,` représente une virgule littérale sauf dans une liste de dossiers Windows terminée par une barre oblique inverse. Préférer les séparateurs `/` explicites pour les listes portables.

| Motif | Usage | Windows | POSIX |
| --- | --- | --- | --- |
| `a,b` ou `a, b` | les deux | deux motifs | deux motifs |
| `a\,b` | inclusion | virgule littérale | virgule littérale |
| `a\,b`, `foo\,bar/` | exclusion | deux dossiers | virgule littérale |
| `a\,b\,c` | les deux | liste | virgules littérales |
| `a\,b.js`, `dir\,1/` | les deux | virgule littérale | virgule littérale |
| `dist\,*.ts`, `dist\, *.{ts,js}` | exclusion | dossier et motif | virgule littérale |
| `.next\,*.ts`, `packages\app\,*.ts` | exclusion | dossier et motif | virgule littérale |
| `a\,*.js` | inclusion | virgule littérale | virgule littérale |
| `.next\,dist\`, `packages\app\, packages\lib\` | les deux | deux dossiers | deux dossiers |
| `src\{x,y}\*.ts`, `src\[x,y].ts` | les deux | un motif par expression | un motif par expression |

Les espaces autour des séparateurs sont ignorés. Pour exclure un dossier à virgule dans un cas ambigu, écrire `foo[,]bar/`.

Les deux moteurs de recherche relisent une fois chaque fichier correspondant autorisé, jusqu’à 1 Mio. Ils écartent les lignes privées avant les événements, les limites et la mise en cache. Si le fichier est trop grand, illisible ou différent à la ligne indiquée, l’extrait et la correspondance sont masqués. Les chemins refusés restent exclus.

Pour `str_replace`, `src/utils/multi-strategy-match.ts` essaie successivement la correspondance exacte, les espaces normalisés avec conservation de l’indentation, la normalisation Unicode, une expression régulière tolérant les espaces autour des séparateurs de syntaxe, puis Levenshtein (tolérance de 10 %). Le dernier recours dans `src/tools/text-editor.ts` est la similarité LCS à 90 %. Les marqueurs d’omission nouvellement introduits dans un remplacement ou une création, tels que `// ... rest of code` et `// remaining methods ...`, bloquent l’écriture.

La découverte JIT remonte du chemin touché vers la racine. Les noms par défaut sont AGENTS.md, CODEBUDDY.md, CLAUDE.md, GEMINI.md, CONTEXT.md et INSTRUCTIONS.md, avec recherche dans les sous-répertoires de configuration. La limite de troncature par découverte est de 4 000 caractères. Configurer les exclusions glob dans `.codebuddy/settings.json` par `codebuddyMdExcludes`. Les directives de CODEBUDDY.md acceptent les chemins relatifs (`@path/to/file`), ceux du HOME (`@~/…`) et les chemins absolus (`@//…`), jusqu’à cinq niveaux. `src/context/instruction-file-guard.ts` réserve les imports externes aux dossiers de confiance ou aux instructions de l’opérateur (`~/.codebuddy`, `~/.claude`) et refuse les fichiers d’identifiants.

## Configuration des modèles

- `src/config/model-tools.ts` résout fenêtre de contexte, réserve de sortie et format de patch. Les motifs complets, puis les familles, sont essayés dans l’ordre. L’astérisque ne traverse pas la barre oblique. Les motifs comprennent `grok-3*` et `claude-*`. Une famille comme `kimi-k3*` ou `nemotron-3*` reste reconnaissable sous un préfixe (`moonshotai/`, `nvidia/`) ou une étiquette de routage comme `:free`. Faute de déclaration ou découverte, la fenêtre de repli vaut 32 768.
- La découverte dans `src/config/local-runtime-context.ts` consulte notamment Ollama (`/api/show` et `/api/ps`), LM Studio et vLLM. Un serveur local ne peut qu’abaisser une fenêtre explicitement déclarée. Les longueurs d’un catalogue `/v1/models` (`context_length`, `top_provider`, `max_model_len`, selon le service) peuvent remplacer une estimation familiale. La sonde interroge les URL candidates du catalogue en lecture seule et l’agent continue si elle échoue. En l’absence de longueur annoncée, notamment pour les entrées NVIDIA Build concernées, la table des familles sert de repli. La surcharge explicite `CODEBUDDY_MAX_CONTEXT` a priorité.
- Le constructeur réel du prompt système est `src/services/prompt-builder.ts`. Il alloue habituellement 50 % de la fenêtre restante après réserve de sortie, avec un budget cible d’au plus 32 000 jetons, puis tronque selon les priorités de blocs. Les blocs non retirables peuvent dépasser le budget.
- La table validée `src/config/data/model-capabilities.json` est chargée par `model-capability-data.ts` (premier motif correspondant). Une surcharge `~/.codebuddy/models/model-capabilities.json`, ou sous `CODEBUDDY_HOME`, fusionne champ par champ un motif existant à sa position, et place un nouveau motif en tête. Une surcharge invalide est ignorée en entier avec avertissement. Pour recharger en test, appeler `resetModelToolConfigData()`.
- `CODEBUDDY_DYNAMIC_MODELS=true` active la résolution par rôle TOML/environnement (`model-role-resolver.ts`) et le cache fournisseur/URL (`model-discovery-cache.ts`, 60 minutes). Utiliser `buddy models refresh` et `buddy models roles`. Les replis viennent de `model-fallbacks.ts` et `src/config/data/fallbacks.json`. Une surcharge partielle dans `~/.codebuddy/models/fallbacks.json` ou sous `CODEBUDDY_HOME` est validée à l’import. Si elle est invalide, un avertissement accompagne son rejet intégral et la CLI continue. Redémarrer après modification. Le rafraîchissement du catalogue ne réécrit pas ce fichier. Distinguer les replis historiques `roles` des rôles configurés en TOML.
- `src/config/model-price-data.ts` valide les prix versionnés de `src/config/data/model-prices.json` (USD par million de jetons de texte hors cache, source, date et portée). Les estimations héritées sont signalées. L’utilisateur fixe un prix dans son fichier `model-capabilities.json` (`price`). Les prix explicites du catalogue du modèle ont priorité.
- `npm run check:no-hardcoded-models` contrôle, dans `src/` et `cowork/src/`, les identifiants littéraux, les replis vers un fournisseur fixe et les contextes ou prix écrits en nombres, selon le plafond par fichier de `scripts/no-hardcoded-models.baseline.json`. `--list` montre les occurrences et `--update` ne peut qu’abaisser les plafonds. `src/config/constants.ts` expose `SUPPORTED_MODELS` et `TOKEN_LIMITS`. Les profils `[profiles.<name>]` fusionnés et les couples architecte/éditeur `[model_pairs]` sont traités dans `src/config/toml-config.ts`. Les niveaux d’effort low/medium/high définissent température et paramètres de jetons dans `advanced-config.ts`.
- Dans ce dépôt, `.codebuddy/settings.json` désactive la télémétrie. Pour le modèle et le raisonnement, consulter les réglages du projet et `~/.codebuddy/user-settings.json`, puis les valeurs intégrées. TypeScript est strict et ESM. Les alias TS et l’alias de test `@` vers `src` ne changent pas la convention des imports relatifs.

### Migrer un ancien catalogue utilisateur

Depuis le dépôt, `node scripts/preview-model-overlay-migration.mjs /chemin/vers/plugin-provider-catalogs.json` affiche les fragments JSON à fusionner dans les fichiers indiqués sous `~/.codebuddy/models/`. La commande accepte aussi `chatgpt-oauth-models.json` et l'ancien `fallbacks.json`. Elle lit uniquement le fichier nommé. Conserver une copie des surcharges et comparer les clés déjà personnalisées avant de reporter les valeurs. Les chargeurs vérifient le type et la structure des fichiers au prochain démarrage.

Le code 0 indique que toutes les rubriques fournies ont une correspondance. Le code 2 donne les fragments disponibles et liste dans `manual` les rubriques qui demandent une décision. Le code 1 signale une entrée illisible ou un format de fichier inconnu.

| Ancien réglage à examiner | Décision pour le profil actuel |
|---|---|
| ChatGPT, `codexClientVersion` | Utiliser le réglage `codexClientVersion`. |
| ChatGPT, `offlineProfiles`, `defaultOfflineReasoningEfforts` | Le catalogue du compte prime. Pour le repli hors ligne, choisir les listes `chatgptOAuth.ultraEffortModels` et `maxEffortModels` dans `fallbacks.json`. Les profils de ces listes utilisent Responses Lite. Pour un effort `low` par défaut, utiliser `lowDefaultModels` avec `CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS=1`. Une combinaison libre d'efforts et de transport exige une revue manuelle. |
| Plugins Groq et Ollama, `defaultContextWindow`, Groq `preferredModelId` et `baseUrl` | Les fenêtres connues se configurent par modèle. Groq partage un seul modèle pour la préférence et le défaut. Conserver son point de terminaison intégré. |
| `additionalProviders` | Pour Mistral et Venice, `additionalProviderModels` de `fallbacks.json` accepte `models` et `defaultModel`. Les destinations réseau et noms de variables d'identification relèvent du fournisseur. |
| `modelHubRecommended` | Fusionner par identifiant dans la liste complète `recommendedModels` de `local-model-policy.json` pour conserver les recommandations existantes. |
| Anciens replis propres à une commande, à un sous-agent ou à un serveur | Examiner les consommateurs avant de modifier un défaut partagé. Le script indique chaque clé sans équivalent direct. |

## Guides par sous-système

| Sujet | Contrat et documentation détaillée |
| --- | --- |
| Outils de projet locaux | [Racines et chemins, graphe persistant, archives et diagnostics de dépendances](outils-projet-locaux.md). [Notes d’évolution du produit](self-evolution.md). |
| Auto-amélioration | `CODEBUDDY_SELF_IMPROVE=true` active les leçons, outils `authored__*` en bac à sable avec cas réservés, skills `authored-*` avec pare-feu et couverture, et stratégies sous `.codebuddy/strategies/` (option `CODEBUDDY_SELF_IMPROVE_STRATEGIES`). Les imports portent le préfixe `imported-*`. `buddy improve strategies --compose` ou `CODEBUDDY_SELF_IMPROVE_STRATEGIES_COMPOSE=true` soumet chaque candidat INV/DOM puis le composite à la même porte empirique. `CODEBUDDY_SELF_IMPROVE_EVOLUTION_SOURCE=true` autorise la lecture de notes structurées de CHANGELOG.md et leur archivage avec `provenance: changelog`. Ces options sont inactives par défaut. Le moteur ne modifie jamais `src/`. [Sous-systèmes](reference-sous-systemes.md) |
| Flotte | Les bridges sous `src/fleet/` sont raccordés au serveur WebSocket. `peer.chat` est un appel ponctuel. Les sessions `start`, `continue`, `continue-stream`, `end`, `list` sont sérialisées FIFO par session, persistent sous `~/.codebuddy/peer-sessions/*.json` et expirent après 30 minutes d’inactivité par défaut (`CODEBUDDY_PEER_SESSION_IDLE_MS`). La liste retourne les métadonnées seules. `peer.tool.invoke` et son streaming partagent les contrôles de confidentialité, périmètre et confirmation du guide racine. `CODEBUDDY_PEER_MAX_DEPTH` et `CODEBUDDY_PEER_ROLE=leaf` limitent la délégation. [Phases V1, d.21–d.23](fleet-guide.md) |
| Routage et salons | `route_peer` et `/fleet route` utilisent `TaskRouter`, les capacités de `peer.describe` et des contraintes de coût, latence et confidentialité pour proposer `peer_delegate`. Le filtre de confidentialité reconnaît notamment SSN, IBAN, téléphone et carte de paiement. `CODEBUDDY_FLEET_ROOMS=true` ajoute les salons signés sur le même WebSocket, politique d’adhésion, journal à rédacteur unique et reprise par curseur. `buddy fleet rooms` et l’outil `fleet_room` respectent la destination et les confirmations. Une observation locale de statut ne doit pas transformer un message de salon en événement sensoriel ou action robot. [Salons](fleet-rooms.md) et [comparatif daté Hermes/OpenClaw](hermes-openclaw-parity.md) |
| Code Explorer | Moteur Rust autonome et optionnel, anciennement GitNexus, indexant le dépôt en graphe. Intégrations dans `src/plugins/code-explorer/`, MCP de `.codebuddy/mcp.json`, outil `code_explorer_ask`, skill fourni et ingestion CKG par `buddy research ingest-code`. Le rafraîchissement d’un index ancien demande `CODEBUDDY_CODE_EXPLORER_AUTOINDEX=true`. [Intégration](code-explorer-integration.md) |
| Code Buddy 2 | Les dix options de la campagne couvrent workspace spéculatif, chronologie, intentions, synchro CKG, auto-évaluation, zoom de contexte, widgets, observation des erreurs, échange de skills et workspace multi-dépôts. Chaque fonction conserve le comportement historique lorsque son option est absente. [Index des dix fonctions](cb2/README.md) |
| Robot et sens | `CODEBUDDY_SENSORY=true buddy server` active `src/sensory/` et ses clients `buddy-sense/` (Rust) et `buddy-vision/` (Python). Le pont écoute sur le loopback, tolère les trames malformées et rejette une connexion WebSocket avec Origin. Utiliser `suppress_origin=True` en Python. Tests sans matériel par `cd buddy-sense && cargo test`. [Sens, thalamus, rêves, parole, vision et entraînement](reference-sous-systemes.md) |
| Film | `src/tools/video/` et `src/agent/film/` construisent les arguments de ffmpeg avec un spawn injectable. Le moteur gl peut se replier sur xfade. `video_stitch` et `buddy film generate\|assemble\|from-prompt` assemblent les clips. Le producteur garde l’avancement dans film.json, génère les scènes avec video_generate, monte transitions et musique puis contrôle la qualité. La commande assemble réemploie les clips prêts avec ffmpeg seul. [Production de film](reference-sous-systemes.md) |
| Mémoire | `src/memory/persistent-memory.ts` conserve préférences, décisions et pièges entre sessions dans `.codebuddy/CODEBUDDY_MEMORY.md` et `~/.codebuddy/memory.md`. `buddy --init` crée aussi un AGENTS.md pour les agents qui lisent ce format. Le registre JSONL collectif append-only, `~/.codebuddy/collective/ckg-ledger.jsonl`, est activé par `CODEBUDDY_COLLECTIVE_MEMORY`. Le sidecar Rust de `buddy-memory/` est choisi si disponible, `CODEBUDDY_CKG_ENGINE=ts` impose TypeScript. [Moteur CKG](ckg-engine.md) |
| Variables | Le [répertoire des variables](environment-variables.md) couvre les clés de découverte des fournisseurs, `CODEBUDDY_MAX_CONTEXT`, le repli fournisseur, la racine de flotte, `JWT_SECRET`, `YOLO_MODE`, `MAX_COST` et les réglages des canaux, de la présence et du mobile. `CODEBUDDY_PRESENCE_USER_NAME` donne le nom dans les explications vocales (défaut « l’utilisateur »). `CODEBUDDY_LESSON_AUTO_PROMOTE=true` permet de promouvoir la leçon générique après échec puis succès du même outil dans un run terminé. `CODEBUDDY_FOOTER_COST_CONTEXT=true` affiche le coût et l’estimation de contexte dans le pied de l’interface terminal. Ces deux derniers réglages sont désactivés par défaut. |

## Cowork

L’application Electron a son propre package.json. Les deux manifestes demandent Node ≥22.23.4. L’interface utilise Vite/React, la base better-sqlite3 et les scénarios de bout en bout Playwright. Depuis la racine, lancer `npm run build:gui` ou `npm run dev:gui`. Dans `cowork/`, utiliser `npm run dev`, `npm test` ou `npm run test:e2e`. Le postinstall appelle `npm run rebuild` pour l’ABI Electron. Sous Linux, la boucle de développement utilise `npm run build:vite` (tas de 8 Gio, nécessaire au gros bundle), puis Electron avec les options de la recette locale (`--no-sandbox --disable-gpu` dans ce contexte de développement). Le temps indicatif historique du build Vite était d’environ 30 secondes. [Architecture](../cowork/ARCHITECTURE.md) et [développement Linux](../cowork/DEV-LINUX.md)

- La régression rc.8 corrigée par `751f7eb6` provenait de deux variables mainWindow. L’envoi `sendToRenderer()` lisait une fenêtre nulle et perdait silencieusement les notifications. Garder les accesseurs `getMainWindow()` et `setMainWindow()` dans `cowork/src/main/window-management.ts` et enregistrer chaque nouvelle fenêtre.
- Le fournisseur partagé `@phuetz/ai-providers` a été intégré dans `src/providers/_shared/` (`5757b197`). Conserver cette implantation sans recréer le lien symbolique de workspace.
- `startServer()` résout le secret au démarrage du serveur de production. `ServerBridge` crée si nécessaire un secret hexadécimal de 64 octets aléatoires. Pour le persister, passer par Settings → Embedded server (`SettingsServer.tsx`).
- Les workflows visuels utilisent l’`Orchestrator` du cœur et le pool de quatre agents du bridge. Après `task_created`, planifier `processQueue` avec `queueMicrotask`. Enregistrer la capture de `workflow_started` avec `prependListener` pour établir la correspondance instance/workflow avant les événements globaux. Ces ordres évitent respectivement une file bloquée et la perte de l’identifiant.

## Commandes et modes

Utiliser `buddy --help` pour l’aide courte, `buddy --help-all` pour l’inventaire CLI et `/tools` pour les outils en session.

| Commandes | Usage |
| --- | --- |
| `buddy`, `buddy --profile <name>` | Chat interactif et profil nommé |
| `buddy login`, `buddy whoami`, `buddy onboard`, `buddy doctor [--fix]` | Connexion ChatGPT OAuth sur abonnement sans clé API dédiée, état de l’authentification et du plan, assistant de configuration, diagnostic. Pour les réparations, arrêter les processus concernés au préalable. [Risque de téléchargement d’un modèle Ollama et de suppression de fichiers `.lock` et `.pid` sans confirmation](install.md#before-automatic-repairs). |
| `buddy server [--port N]`, `buddy pair [--url URL]`, `buddy devices list\|revoke\|rename` | Serveur de flotte, code local unique avec QR ANSI valable dix minutes, gestion des appareils Android (`revoke <id>`, `rename <id> <name>`) |
| `buddy token [--env file] [--qr] [--telegram]`, `buddy fleet token` | Même mécanisme d’émission de JWT. Le premier fournit une URL PWA avec fragment `#token=`. La variante flotte ajoute les scopes `fleet:listen` et `peer:invoke` par défaut. |
| `buddy dev plan\|run\|pr\|fix-ci`, `buddy run list\|show\|tail\|replay\|trajectory` | Workflows de développement à politique d’écriture stricte par défaut et observation des exécutions |
| `buddy autonomy status\|run\|briefing\|bench\|tasks` | Flotte autonome. Alias `buddy colab`. |
| `buddy research "<topic>"`, `buddy flow "<goal>"` | Recherche large ou profonde avec citations (`--deep`), itérations sur les lacunes (`--iterations N`), perspectives STORM (`--perspectives N`, `--storm`), CKG (`--ckg`). Flow planifie, exécute et synthétise. |
| `buddy film generate\|assemble\|status <name>` | Production et reprise de film décrites dans le répertoire des sous-systèmes |
| `buddy loop "<goal>"`, `/loop` | Planifier, exécuter, vérifier, juger, décider, dans les limites `--max-turns` et `--budget`. Le Verifier indépendant peut prolonger une tâche déclarée finie tant qu’elle manque de preuves. `--no-verify` conserve le jugement seul. `--verify-cmd "<shell>"` utilise `makeShellVerifier`, dont le verdict dépend du code de sortie, sans appel modèle pour cette vérification. Ce mode s’appuie sur le moteur d’objectif de `src/agent/dev-loop/dev-loop.ts`. |
| `buddy loop --memento`, `/loop --memento` | Après le nombre de tours fixé par `--memento-turns`, un agent neuf reprend le carnet borné et expurgé écrit sans outils par le modèle sortant dans `.codebuddy/memento/tache-<hash>/carnet.md`. [Memento](memento.md) |
| `buddy backup create\|verify\|list\|restore`, `buddy update [--channel …] [--tag main] [--from-source]` | Sauvegarde, restauration et mise à jour |
| `buddy cost\|changelog\|import\|explain` | Coûts, notes de version, import de configuration/MCP, explication de dépôt (introduction historique, PR 104 et 107) |

En session, `/think off|shallow|medium|deep|exhaustive|status|<problem>` pilote le raisonnement. `/goal <texte>|status|pause|resume|clear` conserve un objectif et son jugement de poursuite. `/loop` ajoute la vérification indépendante. `/batch <objectif>` répartit le travail en parallèle, `/swarm <tâche>` coordonne une équipe et `/team start|add|status|…` gère ses membres.

Pour la flotte, utiliser `/fleet listen`, `/fleet send <pair> <méthode> <json>`, `/fleet history [--type glob] [--json]`, `/fleet status [--with-sessions]`, `/fleet chat start|say|end|list`, `/fleet route` et `/fleet describe`. Pour la mémoire, utiliser `/memory recent|list`, `/memory recall <key> [project|user]` (clé précise), `/memory find <query>` (recherche) ou `/memory forget <key> [project|user]`.

Les autres raccourcis incluent `/compact [level]`, `/config [set] <key> <value>` (notation pointée, SecretRef, simulation et lot JSON), `/switch <model|auto>`, `/btw <question>` (une réponse sans outil ni modification d’historique), `/pr [title] [--draft]`, `/lint run|fix|detect` et `/plan`.

| Réglage | Effet |
| --- | --- |
| YOLO | `buddy --yolo` ou `/yolo on` arme explicitement l’autonomie avec garde-fous (400 tours, plafond usuel de 100 dollars). Gestion par `/yolo on\|off\|safe\|status\|allow\|deny` et `src/utils/autonomy-manager.ts`. |
| Modes agent et plan | plan, code, ask et architect restreignent les outils. `/plan` ouvre une recherche en lecture seule. `submit_plan` demande l’approbation en mémoire. |
| Modes de permission | `--permission-mode <mode>` sélectionne default, plan, acceptEdits, dontAsk ou bypassPermissions. Le service de confirmation consulte la politique de `src/security/permission-modes.ts`. |
| Modes sécurité et écriture | Modes suggest, auto-edit et full-auto. La politique `src/security/write-policy.ts` accepte strict (écrire via apply_patch), confirm et off. |

## Quand le terminal demande un accord

Le filtre de l’outil shell examine toute la ligne. Un interdit reconnu entraîne un refus, même si une autre partie est inconnue. Une syntaxe inconnue exige un accord ponctuel au terminal local. Sans personne à ce terminal, la commande est refusée. Une ligne comprise reste soumise aux permissions et au bac à sable.

Sous Bash et les shells POSIX pris en charge, les contrôles portent sur les lignes recollées. Pour revenir au dossier personnel, utiliser `cd ~`. Dans `cd ~/"mon dossier"` ou `cd ~/mon\ dossier`, l’espace appartient au nom du dossier. Sortir de l’espace de travail exige toujours un accord.

Sous cmd et PowerShell, seuls les programmes de [la liste Windows](../src/config/data/windows-programs.json) sont reconnus par leur nom simple. Les arguments peuvent contenir lettres ASCII, chiffres, point, tiret, souligné, deux-points, barres et arobase. Entourer un argument contenant des espaces de guillemets doubles. Les virgules et signes égal ne sont admis qu’entre ces guillemets, avec au moins une espace dans l’argument sous PowerShell. Les chemins relatifs à un lecteur, les barres finales, les alias, les lanceurs et les redirections demandent une revue. Les deux shells admettent les tubes simples, cmd accepte aussi `&&` et `||`. Quand un autre shell lance cmd ou PowerShell, le filtre examine aussi le texte intérieur et demande une revue s’il est entre guillemets.

Pour remplacer la partie commune de la liste, définir par exemple `CODEBUDDY_WINDOWS_PROGRAMS=git,node,npm,dotnet` dans l’environnement de lancement, puis relancer la CLI. Les commandes propres à chaque shell restent disponibles. La CLI ignore les valeurs chargées ensuite depuis le projet. Ne choisir que des programmes dont vous connaissez la provenance et le traitement des arguments.

Le filtre compare la syntaxe aux arguments attendus. Il ne vérifie ni le binaire trouvé dans le PATH, ni les alias personnalisés, ni le contenu ou les effets d’un script. Garder le bac à sable actif et examiner le texte et le dossier avant de donner son accord.

## Serveur et appareils

Par défaut `buddy server` écoute sur `127.0.0.1:3000`. L’API HTTP et le WebSocket `/ws` partagent le même listener, identifié également par `ss -ltnp`. Un second port de flotte suppose un second processus. L’exposition réseau est explicite (`--host` ou `HOST`). Configurer le secret JWT du serveur exposé, les proxys de confiance (`CODEBUDDY_TRUSTED_PROXIES`) et les origines. Le serveur interne de `buddy daemon start` est borné au loopback sans JWT. Pour une connexion distante, utiliser un serveur authentifié explicitement configuré. [Déploiement](deployment.md)

- Les origines CORS par défaut sont locales. Pour une origine non admise, HTTP omet l’en-tête de lecture du navigateur. Le WebSocket refuse la négociation avec `403 Forbidden origin`. L’accès dépend du réseau et de l’authentification. Le serveur borne normalement le débit à 100 requêtes/minute. Les JWT sans expiration numérique ou vérifiés avec un secret vide sont refusés. Le statut avant authentification donne uniquement connectionId et authenticated à false. Voir aussi [Sécurité](security.md).
- Les routes comprennent `/api/health` (champ `apiHeartbeat`, sonde de 30 s dans `src/server/heartbeat-monitor.ts`), `/api/chat`, `/api/chat/completions` (compatible OpenAI), `/api/sessions`, `/api/memory`, `/api/a2a/*` (AgentCard et cycle des tâches), `/__codebuddy__/canvas/:id` et `/__codebuddy__/a2ui/`.
- Le handler de `/ws` traite notamment authenticate, chat, stop, execute_tool, ping, status, avatar.* et peer:*. Le protocole connect → hello_ok → auth → session_*/presence relève de la bibliothèque `src/gateway/`. `buddy server` n’instancie pas ce gateway à son port par défaut.
- Les routes POST register, challenge et verify sous `/api/auth/device` sont publiques, limitées chacune à dix requêtes/minute par IP de transport. Seule la commande locale pair émet le code d’enrôlement. Une preuve P-256/ES256 donne un JWT d’une heure, avec `profile: "agent"`, `identity: "owner"` et `amr: ["biometric", "device"]`. Le tour WebSocket utilise le mode de permission default et le pont de confirmation même si la PWA est inactive. `getDeviceSessionIdentity()` de `src/server/auth/device-session-context.ts` donne l’identité signée du tour au compagnon, `ctx.principal` la donne aux extensions. Les jetons historiques gardent leur routage. `~/.codebuddy/devices.json` utilise une enveloppe atomique verrouillée commune aux nœuds SSH/ADB, avec champ distinct deviceAuth. HTTP et WS vérifient la révocation. [Intégration Android](mobile-pwa.md#application-android)
- Les lecteurs directs bloquent les chemins d’identifiants classés. Le filtre statique du shell ne constitue pas une garantie de confidentialité des objets Git, ni de toutes les lectures récursives ou résolues à l’exécution. Garder les secrets hors des fichiers suivis.

## Repères de test et de maintenance

Le registre intégré comprend PDF, Excel, DataAnalysis, SQL, Archive, CodeGuardian, SecurityReview, SWE et Verifier. Le dernier produit une revue indépendante avec preuves. Les tests SQLite conditionnels sondent la disponibilité de la liaison native. Les tests Commander, Bash, canaux, nœuds et portabilité ont leurs recettes dans les [pièges des tests](testing-gotchas.md). `scripts/check-circular-deps.ts` exécute le contrôle circulaire avec madge. Les nouvelles conventions de commits suivent `commitlint.config.js`.

Quelques modules de la livraison V1.1 restent utiles pour la maintenance. `generateJsonWithRetry` de `src/utils/llm-retry.ts` récupère le JSON des réponses Markdown et retente une réponse invalide. La mémoire des faits valide les actions ADD, UPDATE, DELETE ou NONE avec Zod. Le watchdog de l’opérateur de navigateur vérifie les blocages, dont les CAPTCHA, à intervalle de trois secondes. Le qualificateur bayésien fournit régression gaussienne et score BALD, et la mémoire enrichie classe les souvenirs par pertinence et incertitude. Le compilateur DAG de Cowork traite boucles et lots parallèles. Le TTS accepte Piper local avec lecteur WAV natif. Pour les travaux de sécurité, respecter la règle du dépôt qui écarte les scripts d’exploitation ciblés. [Politique de sécurité](security.md)

### Sélection explicite d'outils pour un modèle local

Pour limiter les schémas envoyés à un petit modèle local, définir par exemple
`CODEBUDDY_LOCAL_TOOLS=view_file,search` avant de lancer `buddy` ou `buddy server`.
La liste, séparée par des virgules, accepte les mêmes motifs que `--enabled-tools`.
Elle s'ajoute aux filtres existants par intersection : elle ne réactive jamais un
outil interdit. Les outils exclus ne sont plus disponibles pour cette session,
ce qui peut empêcher certaines tâches. Cette option est explicite et s'applique
à tous les fournisseurs du processus ; ne la définir que pour le lancement local
voulu. Si elle est absente ou vide, le filtrage habituel est inchangé.
