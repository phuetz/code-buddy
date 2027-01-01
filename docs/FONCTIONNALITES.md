# Fonctionnalités de Code Buddy

Ce catalogue couvre **91 capacités visibles par l’utilisateur** dans le code source actuel. « Raccordée » signifie que les fichiers et les maillons déclarés du point d’entrée existent. « Testée localement » exige une vraie commande ou un tour agent sous HOME isolé avec trace. Aucune entrée n’est présentée comme déployée depuis ce checkout. Le bénéfice décrit la capacité visée par le raccordement ; la preuve d’exécution ne couvre que le scénario nommé dans sa trace.

Les journaux d’essai ne sont pas distribués. [Consulter le catalogue local](catalog/README.md) pour voir ce que votre installation peut vérifier.

## Agent et outils

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `resource-catalog-tool` — Outil de sélection des ressources | Trouvez les ressources disponibles pour une tâche d’agent. | **Testée localement** |
| `cli-code-explorer` — Code Explorer integration | Inspectez les relations du code et la synchronisation de session. | **Raccordée** |
| `cli-tools` — Tool availability | Inspectez les outils disponibles et leurs profils. | **Testée localement** |
| `cli-autonomous-code` — Guarded coding cell | Exécutez un contrat de codage autonome encadré. | **Testée localement** |
| `cli-dev` — Developer workflows | Lancez des parcours guidés de planification, réalisation et vérification. | **Testée localement** |
| `cli-skills` — Installed skills | Listez les packs de skills installés et leur origine. | **Testée localement** |
| `cli-bundles` — Skill bundles | Regroupez des skills sous une commande nommée. | **Testée localement** |
| `cli-lsp` — LSP diagnostics | Inspectez les diagnostics du serveur de langage. | **Échec constaté** |
| `tool-web-search` — Web search | Obtenez des résultats web pour une tâche de l’agent. | **Raccordée** |
| `tool-browser` — Browser automation | Parcourez des pages avec l’outil navigateur de l’agent. | **Testée localement** |
| `tool-deep-research` — Deep research | Préparez un rapport de recherche étayé en plusieurs étapes. | **Raccordée** |
| `tool-verify` — Verification tool | Demandez à l’agent de vérifier un résultat concret. | **Raccordée** |
| `agent-loop` — Agent tool loop | Poursuivez une demande sur plusieurs réponses du modèle et résultats d’outils. | **Testée localement** |
| `tool-read-file` — File reading | Laissez l’agent lire un fichier du projet avant de répondre. | **Testée localement** |
| `context-tool-selection` — Tool selection | Sélectionnez les outils pertinents tout en gardant leur recherche. | **Testée localement** |

## Fournisseurs et bascule

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `cli-auth-profile` — Authentication profiles | Gérez les profils d’authentification des fournisseurs. | **Échec constaté** |
| `provider-ollama` — Local Ollama provider | Utilisez un modèle servi localement sans clé API payante. | **Testée localement** |
| `provider-failover` — Provider failover | Basculez vers un fournisseur configuré après un échec admissible. | **Raccordée** |
| `provider-chatgpt-oauth` — ChatGPT OAuth provider | Utilisez un backend Responses authentifié par ChatGPT. | **Raccordée** |
| `provider-gemini-cli` — Gemini CLI provider | Utilisez le sous-processus Gemini CLI comme voie vers le modèle. | **Raccordée** |
| `provider-agy-cli` — AGY CLI provider | Utilisez le sous-processus AGY CLI comme voie vers le modèle. | **Raccordée** |

## Contexte et mémoire

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `cli-curator` — Local curator | Examinez des propositions d’entretien de la mémoire, des skills et des coûts. | **Testée localement** |
| `cli-identity` — Agent identity files | Gérez les fichiers locaux d’identité de l’agent et de l’utilisateur. | **Testée localement** |
| `cli-session` — Saved sessions | Gérez les conversations enregistrées et leur reprise. | **Testée localement** |
| `cli-user-model` — User preference model | Examinez un modèle structuré des préférences de travail. | **Testée localement** |
| `context-compaction` — Context compaction | Maintenez les longues conversations dans le budget de contexte du modèle. | **Testée localement** |
| `memory-ckg` — Collective knowledge graph | Rappelez des connaissances partagées par le graphe CKG. | **Testée localement** |
| `context-checkpoints` — Session checkpoints | Créez des points de contrôle et revenez sur les modifications de l’agent. | **Testée localement** |

## Flotte

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `fleet-cli` — Commandes de la flotte | Inspectez et pilotez la flotte multi-agents dans le terminal. | **Testée localement** |
| `cli-ruche` — Signed coordination | Échangez des messages de coordination signés. | **Testée localement** |
| `cli-device` — Remote device nodes | Gérez des nœuds SSH, ADB et locaux. | **Testée localement** |
| `cli-nodes` — Companion app nodes | Gérez les nœuds de l’application compagnon sur ordinateur et mobile. | **Échec constaté** |
| `fleet-peer-chat` — Peer chat | Envoyez une requête au modèle d’un pair connecté de la flotte. | **Testée localement** |
| `fleet-peer-tools` — Peer read-only tools | Demandez un outil autorisé en lecture seule à un pair. | **Testée localement** |
| `fleet-peer-sessions` — Multi-turn peer sessions | Poursuivez une conversation avec un pair de la flotte sur plusieurs tours. | **Testée localement** |

## Serveur et API

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `http-health` — Route HTTP de santé | Vérifiez la santé du serveur HTTP. | **Testée localement** |
| `cli-gateway-pairing` — Gateway pairing approval | Approuvez ou refusez l’association d’un appareil à la passerelle. | **Testée localement** |
| `cli-acp` — Editor agent protocol | Reliez un éditeur à l’agent par ACP sur stdio. | **Testée localement** |
| `cli-proxy` — OpenAI-compatible proxy | Exposez un proxy compatible OpenAI aux clients. | **Testée localement** |
| `cli-token` — API token | Créez un jeton signé d’accès à l’API. | **Testée localement** |
| `cli-pair` — Android pairing | Associez localement un authentificateur Android. | **Testée localement** |
| `cli-devices` — Android devices | Listez et révoquez les authentificateurs associés. | **Testée localement** |
| `http-chat` — Chat HTTP API | Envoyez une requête de conversation en HTTP. | **Testée localement** |
| `http-sessions` — Sessions HTTP API | Inspectez et gérez les sessions enregistrées en HTTP. | **Testée localement** |
| `http-memory` — Memory HTTP API | Lisez et mettez à jour la mémoire de l’agent en HTTP. | **Testée localement** |
| `http-a2a` — A2A task API | Échangez des tâches d’agents sur le point d’entrée A2A. | **Testée localement** |

## Cowork

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `cowork-studio` — App Studio | Itérez sur une application dans le studio de bureau. | **Raccordée** |
| `cowork-video-studio` — Video Studio | Organisez le travail vidéo dans une vue de bureau. | **Raccordée** |
| `cowork-desktop-chat` — Desktop chat | Poursuivez une session dans l’espace de travail Cowork. | **Raccordée** |
| `cowork-desktop-assistant` — Desktop assistant | Ouvrez la vue compagnon dans Cowork. | **Raccordée** |
| `cowork-desktop-settings` — Desktop settings | Réglez Cowork dans la fenêtre de bureau. | **Raccordée** |

## Auto-amélioration et DGM

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `cli-improve` — Empirical improvement | Lancez des expériences d’apprentissage encadrées. | **Testée localement** |
| `cli-evolve` — Evolution experiments | Proposez et examinez des variantes de code par commandes explicites. | **Testée localement** |
| `dgm-learning-cycle` — Learning cycle | Essayez un cycle d’apprentissage borné depuis la commande improve. | **Testée localement** |
| `dgm-authored-tools` — Authored tool experiments | Évaluez des outils proposés par l’agent avec la commande improve. | **Testée localement** |
| `dgm-evolve-propose` — Evolution proposals | Inspectez une proposition d’expérience d’évolution du code. | **Raccordée** |
| `dgm-capability-benchmark` — Capability benchmark | Mesurez un modèle sélectionné sur un scénario de capacité défini. | **Testée localement** |

## Sensoriel et compagnon

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `telegram-channel` — Canal Telegram | Reliez les conversations à Telegram. | **Testée localement** |
| `cli-speak` — Speech synthesis | Produisez une sortie vocale à partir de texte. | **Raccordée** |
| `cli-assistant` — Voice assistant | Configurez l’assistante vocale Lisa. | **Raccordée** |
| `cli-heartbeat` — Heartbeat engine | Inspectez et configurez les réveils périodiques de l’agent. | **Échec constaté** |
| `cli-screen` — Screen capture | Capturez ou surveillez l’activité du bureau. | **Testée localement** |
| `cli-companion` — Companion settings | Configurez le comportement et la voix du compagnon. | **Testée localement** |
| `sensory-voice-loop` — Voice conversation loop | Transformez la parole entendue en réponse vocale du compagnon. | **Raccordée** |

## Vidéo et médias

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `cli-film` — Film production | Assemblez des clips de scènes en film. | **Testée localement** |
| `tool-image-generate` — Image generation | Demandez une image au fournisseur configuré. | **Raccordée** |
| `tool-video-generate` — Video generation | Demandez un clip vidéo au moteur configuré. | **Raccordée** |
| `tool-understand-video` — Video understanding | Extrayez des informations vidéo avec les outils médias configurés. | **Échec constaté** |
| `media-film-assemble` — Film assembly | Assemblez des clips prêts avec transitions et audio. | **Testée localement** |
| `media-video-stitch` — Video clip stitching | Combinez des clips prêts avec transitions. | **Testée localement** |

## Sécurité

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `cli-security` — Security audit | Auditez la sécurité du projet et du profil local. | **Testée localement** |
| `cli-groups` — Group chat security | Configurez les accès aux discussions de groupe. | **Échec constaté** |
| `cli-policy` — Policy diagnostics | Inspectez et réparez les constats de politique par domaine. | **Testée localement** |
| `cli-secrets` — Encrypted secrets vault | Gérez les identifiants dans le coffre local chiffré. | **Testée localement** |
| `cli-approvals` — Action approvals | Examinez les approbations d’outils et d’actions en attente. | **Raccordée** |
| `security-sandbox` — Native shell sandbox | Confinez les commandes shell lorsque le bac à sable natif est activé. | **Testée localement** |
| `security-skill-firewall` — Skill firewall | Analysez les skills à la recherche de capacités risquées avant usage. | **Testée localement** |

## CLI et parcours

| Fonctionnalité | Bénéfice utilisateur | État |
|---|---|---|
| `catalog-status` — Catalogue des états et preuves | Consultez le niveau de preuve des fonctionnalités avant de les présenter. | **Testée localement** |
| `cli-daemon` — Background daemon | Exécutez Code Buddy comme processus de fond administré. | **Testée localement** |
| `cli-trigger` — Event triggers | Configurez des réponses de l’agent déclenchées par événement. | **Testée localement** |
| `cli-widgets` — Conversation widgets | Gérez les widgets intégrés aux conversations. | **Testée localement** |
| `cli-hub` — Skills marketplace | Recherchez et gérez des skills partagés. | **Raccordée** |
| `cli-triage` — Support bundle | Créez un dossier de diagnostic local expurgé. | **Testée localement** |
| `cli-hermes` — Hermes profile | Inspectez le profil agent natif de type Hermes. | **Testée localement** |
| `cli-config` — Configuration | Inspectez la configuration effective et les réglages manquants. | **Testée localement** |
| `cli-run` — Run observability | Inspectez les traces et rejouez les exécutions de l’agent. | **Testée localement** |
| `cli-cron` — Scheduled jobs | Créez et gérez des tâches planifiées. | **Testée localement** |
| `cli-insights` — Usage insights | Consultez les mesures de jetons, de coût et d’activité. | **Testée localement** |
| `cli-deploy` — Web deployment workflow | Préparez un déploiement web par un parcours CLI. | **Raccordée** |
| `cli-provision` — Project provisioning | Préparez base de données et authentification d’un projet généré. | **Testée localement** |
| `cli-update` — Update channels | Inspectez les canaux de mise à jour. | **Raccordée** |

## Limites

La plupart des capacités demandent un service, un second pair, des médias, du matériel, des identifiants ou une session Electron avant de pouvoir être validées en situation. La raison figure pour chaque entrée dans le champ `verificationLimit` du catalogue local. La découverte automatique ajoute d’autres noms CLI/outils à implémentation **inconnue** ; ils ne font pas partie de ces 91 affirmations.
