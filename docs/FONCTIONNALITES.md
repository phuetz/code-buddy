# Fonctionnalités de Code Buddy

Ce catalogue couvre **91 capacités visibles par l’utilisateur** dans le code source actuel. « Raccordée » signifie que les fichiers et les maillons déclarés du point d’entrée existent. « Testée localement » exige une vraie commande ou un tour agent sous HOME isolé avec trace. Aucune entrée n’est présentée comme déployée depuis ce checkout. Le bénéfice décrit la capacité visée par le raccordement ; la preuve d’exécution ne couvre que le scénario nommé dans sa trace.

Preuves : Validation interne (hors arbre public) · Validation interne (hors arbre public).

## Agent et outils

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `resource-catalog-tool` — Outil de sélection des ressources | Trouvez les ressources disponibles pour une tâche d’agent. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-code-explorer` — Code Explorer integration | Inspectez les relations du code et la synchronisation de session. | **Raccordée** | Validation interne (hors arbre public) |
| `cli-tools` — Tool availability | Inspectez les outils disponibles et leurs profils. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-autonomous-code` — Guarded coding cell | Exécutez un contrat de codage autonome encadré. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-dev` — Developer workflows | Lancez des parcours guidés de planification, réalisation et vérification. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-skills` — Installed skills | Listez les packs de skills installés et leur origine. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-bundles` — Skill bundles | Regroupez des skills sous une commande nommée. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-lsp` — LSP diagnostics | Inspectez les diagnostics du serveur de langage. | **Échec constaté** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `tool-web-search` — Web search | Obtenez des résultats web pour une tâche de l’agent. | **Raccordée** | Validation interne (hors arbre public) |
| `tool-browser` — Browser automation | Parcourez des pages avec l’outil navigateur de l’agent. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `tool-deep-research` — Deep research | Préparez un rapport de recherche étayé en plusieurs étapes. | **Raccordée** | Validation interne (hors arbre public) |
| `tool-verify` — Verification tool | Demandez à l’agent de vérifier un résultat concret. | **Raccordée** | Validation interne (hors arbre public) |
| `agent-loop` — Agent tool loop | Poursuivez une demande sur plusieurs réponses du modèle et résultats d’outils. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `tool-read-file` — File reading | Laissez l’agent lire un fichier du projet avant de répondre. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `context-tool-selection` — Tool selection | Sélectionnez les outils pertinents tout en gardant leur recherche. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## Fournisseurs et bascule

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `cli-auth-profile` — Authentication profiles | Gérez les profils d’authentification des fournisseurs. | **Échec constaté** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `provider-ollama` — Local Ollama provider | Utilisez un modèle servi localement sans clé API payante. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `provider-failover` — Provider failover | Basculez vers un fournisseur configuré après un échec admissible. | **Raccordée** | Validation interne (hors arbre public) |
| `provider-chatgpt-oauth` — ChatGPT OAuth provider | Utilisez un backend Responses authentifié par ChatGPT. | **Raccordée** | Validation interne (hors arbre public) |
| `provider-gemini-cli` — Gemini CLI provider | Utilisez le sous-processus Gemini CLI comme voie vers le modèle. | **Raccordée** | Validation interne (hors arbre public) |
| `provider-agy-cli` — AGY CLI provider | Utilisez le sous-processus AGY CLI comme voie vers le modèle. | **Raccordée** | Validation interne (hors arbre public) |

## Contexte et mémoire

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `cli-curator` — Local curator | Examinez des propositions d’entretien de la mémoire, des skills et des coûts. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-identity` — Agent identity files | Gérez les fichiers locaux d’identité de l’agent et de l’utilisateur. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-session` — Saved sessions | Gérez les conversations enregistrées et leur reprise. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-user-model` — User preference model | Examinez un modèle structuré des préférences de travail. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `context-compaction` — Context compaction | Maintenez les longues conversations dans le budget de contexte du modèle. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `memory-ckg` — Collective knowledge graph | Rappelez des connaissances partagées par le graphe CKG. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `context-checkpoints` — Session checkpoints | Créez des points de contrôle et revenez sur les modifications de l’agent. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## Flotte

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `fleet-cli` — Commandes de la flotte | Inspectez et pilotez la flotte multi-agents dans le terminal. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-ruche` — Signed coordination | Échangez des messages de coordination signés. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-device` — Remote device nodes | Gérez des nœuds SSH, ADB et locaux. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-nodes` — Companion app nodes | Gérez les nœuds de l’application compagnon sur ordinateur et mobile. | **Échec constaté** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `fleet-peer-chat` — Peer chat | Envoyez une requête au modèle d’un pair connecté de la flotte. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `fleet-peer-tools` — Peer read-only tools | Demandez un outil autorisé en lecture seule à un pair. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `fleet-peer-sessions` — Multi-turn peer sessions | Poursuivez une conversation avec un pair de la flotte sur plusieurs tours. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## Serveur et API

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `http-health` — Route HTTP de santé | Vérifiez la santé du serveur HTTP. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-gateway-pairing` — Gateway pairing approval | Approuvez ou refusez l’association d’un appareil à la passerelle. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-acp` — Editor agent protocol | Reliez un éditeur à l’agent par ACP sur stdio. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-proxy` — OpenAI-compatible proxy | Exposez un proxy compatible OpenAI aux clients. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-token` — API token | Créez un jeton signé d’accès à l’API. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-pair` — Android pairing | Associez localement un authentificateur Android. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-devices` — Android devices | Listez et révoquez les authentificateurs associés. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `http-chat` — Chat HTTP API | Envoyez une requête de conversation en HTTP. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `http-sessions` — Sessions HTTP API | Inspectez et gérez les sessions enregistrées en HTTP. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `http-memory` — Memory HTTP API | Lisez et mettez à jour la mémoire de l’agent en HTTP. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `http-a2a` — A2A task API | Échangez des tâches d’agents sur le point d’entrée A2A. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## Cowork

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `cowork-studio` — App Studio | Itérez sur une application dans le studio de bureau. | **Raccordée** | Validation interne (hors arbre public) |
| `cowork-video-studio` — Video Studio | Organisez le travail vidéo dans une vue de bureau. | **Raccordée** | Validation interne (hors arbre public) |
| `cowork-desktop-chat` — Desktop chat | Poursuivez une session dans l’espace de travail Cowork. | **Raccordée** | Validation interne (hors arbre public) |
| `cowork-desktop-assistant` — Desktop assistant | Ouvrez la vue compagnon dans Cowork. | **Raccordée** | Validation interne (hors arbre public) |
| `cowork-desktop-settings` — Desktop settings | Réglez Cowork dans la fenêtre de bureau. | **Raccordée** | Validation interne (hors arbre public) |

## Auto-amélioration et DGM

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `cli-improve` — Empirical improvement | Lancez des expériences d’apprentissage encadrées. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-evolve` — Evolution experiments | Proposez et examinez des variantes de code par commandes explicites. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `dgm-learning-cycle` — Learning cycle | Essayez un cycle d’apprentissage borné depuis la commande improve. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `dgm-authored-tools` — Authored tool experiments | Évaluez des outils proposés par l’agent avec la commande improve. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `dgm-evolve-propose` — Evolution proposals | Inspectez une proposition d’expérience d’évolution du code. | **Raccordée** | Validation interne (hors arbre public) |
| `dgm-capability-benchmark` — Capability benchmark | Mesurez un modèle sélectionné sur un scénario de capacité défini. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## Sensoriel et compagnon

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `telegram-channel` — Canal Telegram | Reliez les conversations à Telegram. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-speak` — Speech synthesis | Produisez une sortie vocale à partir de texte. | **Raccordée** | Validation interne (hors arbre public) |
| `cli-assistant` — Voice assistant | Configurez l’assistante vocale Lisa. | **Raccordée** | Validation interne (hors arbre public) |
| `cli-heartbeat` — Heartbeat engine | Inspectez et configurez les réveils périodiques de l’agent. | **Échec constaté** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-screen` — Screen capture | Capturez ou surveillez l’activité du bureau. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-companion` — Companion settings | Configurez le comportement et la voix du compagnon. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `sensory-voice-loop` — Voice conversation loop | Transformez la parole entendue en réponse vocale du compagnon. | **Raccordée** | Validation interne (hors arbre public) |

## Vidéo et médias

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `cli-film` — Film production | Assemblez des clips de scènes en film. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `tool-image-generate` — Image generation | Demandez une image au fournisseur configuré. | **Raccordée** | Validation interne (hors arbre public) |
| `tool-video-generate` — Video generation | Demandez un clip vidéo au moteur configuré. | **Raccordée** | Validation interne (hors arbre public) |
| `tool-understand-video` — Video understanding | Extrayez des informations vidéo avec les outils médias configurés. | **Échec constaté** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `media-film-assemble` — Film assembly | Assemblez des clips prêts avec transitions et audio. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `media-video-stitch` — Video clip stitching | Combinez des clips prêts avec transitions. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## Sécurité

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `cli-security` — Security audit | Auditez la sécurité du projet et du profil local. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-groups` — Group chat security | Configurez les accès aux discussions de groupe. | **Échec constaté** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-policy` — Policy diagnostics | Inspectez et réparez les constats de politique par domaine. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-secrets` — Encrypted secrets vault | Gérez les identifiants dans le coffre local chiffré. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-approvals` — Action approvals | Examinez les approbations d’outils et d’actions en attente. | **Raccordée** | Validation interne (hors arbre public) |
| `security-sandbox` — Native shell sandbox | Confinez les commandes shell lorsque le bac à sable natif est activé. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `security-skill-firewall` — Skill firewall | Analysez les skills à la recherche de capacités risquées avant usage. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |

## CLI et parcours

| Fonctionnalité | Bénéfice utilisateur | État | Preuve |
|---|---|---|---|
| `catalog-status` — Catalogue des états et preuves | Consultez le niveau de preuve des fonctionnalités avant de les présenter. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-daemon` — Background daemon | Exécutez Code Buddy comme processus de fond administré. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-trigger` — Event triggers | Configurez des réponses de l’agent déclenchées par événement. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-widgets` — Conversation widgets | Gérez les widgets intégrés aux conversations. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-hub` — Skills marketplace | Recherchez et gérez des skills partagés. | **Raccordée** | Validation interne (hors arbre public) |
| `cli-triage` — Support bundle | Créez un dossier de diagnostic local expurgé. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-hermes` — Hermes profile | Inspectez le profil agent natif de type Hermes. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-config` — Configuration | Inspectez la configuration effective et les réglages manquants. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-run` — Run observability | Inspectez les traces et rejouez les exécutions de l’agent. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-cron` — Scheduled jobs | Créez et gérez des tâches planifiées. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-insights` — Usage insights | Consultez les mesures de jetons, de coût et d’activité. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-deploy` — Web deployment workflow | Préparez un déploiement web par un parcours CLI. | **Raccordée** | Validation interne (hors arbre public) |
| `cli-provision` — Project provisioning | Préparez base de données et authentification d’un projet généré. | **Testée localement** | Validation interne (hors arbre public); Validation interne (hors arbre public) |
| `cli-update` — Update channels | Inspectez les canaux de mise à jour. | **Raccordée** | Validation interne (hors arbre public) |

## Limites

La plupart des capacités demandent un service, un second pair, des médias, du matériel, des identifiants ou une session Electron avant de pouvoir être validées en situation. La raison figure pour chaque entrée dans l’Validation interne (hors arbre public) et dans le Validation interne (hors arbre public). La découverte automatique ajoute d’autres noms CLI/outils à implémentation **inconnue** ; ils ne font pas partie de ces 91 affirmations.
