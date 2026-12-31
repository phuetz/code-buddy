## [2.4.0] (2026-12-31)

Première version publiée depuis 2.2.0 (17/09/2026). Les numéros 2.3.0 et 2.4.0-rc.1 décrits plus bas n’ont jamais été publiés sur npm : leur contenu est compris dans 2.4.0. Cette section résume ce qui change pour une personne qui met à jour depuis 2.2.0. Le détail suit.

### À vérifier avant de mettre à jour

- **Hooks, reprises autonomes et vérifications.** Plusieurs commandes changent de comportement. Lire les entrées marquées « Changement de compatibilité » dans [Corrections et changements de compatibilité](#corrections-et-changements-de-compatibilité), plus bas dans cette version.
- **Configuration des projets.** Si un serveur utilise les canaux définis dans un projet, approuvez ce dossier avec `buddy trust` après vérification, ou placez la configuration dans `~/.codebuddy/`. Vous pouvez aussi indiquer le fichier avec `--config` ou `CODEBUDDY_CHANNEL_CONFIG`.
- **Clés et adresses.** Une clé n’est envoyée qu’à l’adresse pour laquelle elle a été résolue. Avec `--base-url`, `--profile` ou un alias qui ne donne que `base_url`, un serveur local reçoit une clé factice ; pour un proxy distant, ajouter `--api-key` ou la variable du fournisseur. Sinon la commande s’arrête avec un message. Une clé enregistrée reste liée à l’adresse enregistrée avec elle : si `GROK_BASE_URL` désigne une autre adresse, donner aussi la clé. `--save-settings` enregistre les deux ou aucune ; une clé donnée seule n’est pas enregistrée quand un profil ou l’environnement l’envoie ailleurs qu’à l’adresse enregistrée (ajouter `--base-url`) ; si rien n’est encore enregistré, l’adresse retenue est affichée. Deux services d’une même passerelle (`/equipe-a/v1` et `/equipe-b/v1`) ont chacun leur clé. `buddy onboard` et `buddy provider` suivent la même règle : changer de fournisseur n’emporte plus l’ancienne clé, et une clé encore en clair passe dans le magasin chiffré.
- **Mode tout en local.** Avec `CODEBUDDY_LOCAL_ONLY=true`, les connexions TCP, UDP et DNS contrôlées par Code Buddy restent sur cette machine, y compris pour le modèle principal, les hooks HTTP et les transports réseau MCP. Les commandes de la personne ou de l’agent et les serveurs MCP externes lancés en ligne de commande gardent leur accès réseau. Voir les [limites du mode](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/providers.md#local-only-mode). Pour ne limiter que les replis, utiliser `CODEBUDDY_PROVIDER_FALLBACK_LOCAL_ONLY=true`.
- Cowork associe les clés de vision à leur service. Les hooks HTTP refusent les redirections. Les préférences visuelles d’un projet non approuvé ne peuvent plus demander de secret.
- Ollama, LM Studio et vLLM conservent la fenêtre mesurée au rafraîchissement de la liste. Une nouvelle mesure la remplace. Les capacités annoncées des nouveaux modèles Messages sont prises en compte.
- `buddy cron`, le serveur et le démon partagent désormais le registre sur la même machine. Le serveur l’actualise à chaque demande cron et le démon à chaque passage. Sur disque local, un verrou SQLite protège chaque échéance et se libère à l’arrêt du processus. Arrêter les anciens démons avant la mise à jour. Une tâche longue laisse le démon détecter les ajouts. Les trois types de tâches partagent le délai de reprise après erreur. Un renommage ou un échec manuel ne réveille pas une échéance manquée. Une lecture impossible bloque l’écriture. Une expression cron invalide reste signalée à la reprise.
- Cron indique immédiatement un dossier inaccessible et nomme le verrou abîmé à récupérer [hors fonctionnement](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cron-fiable.md#si-un-verrou-est-abîmé). Une erreur de verrou propre à une tâche laisse passer les autres. Le démon espace les diagnostics et prévient si un ancien démon semble actif. Sous Node 22, le premier chargement du verrou ne laisse plus l’avertissement expérimental de SQLite à l’écran.
- `buddy cron remove`, `pause` et `resume` signalent une suppression concurrente. Une exécution planifiée réussie compte pour la limite `maxRuns` abaissée pendant son traitement. L’outil `cronjob` de l’agent signale aussi cette suppression. Le résultat d’un nouvel essai est pris en compte même si la tâche est modifiée, suspendue ou reprise pendant son exécution.
- Une tâche à échéance unique garde son échéance pendant une écriture lente. Une désactivation refusée ne relance ni une tâche en cours ni une ancienne tâche expirée. Les modifications et suppressions de tâches répétées restent acquises après l’arrêt. Une écriture refusée du registre lors d’un ajout ou d’une modification est signalée. L’arrêt empêche le réarmement des minuteurs.
- Le serveur vérifie le modèle demandé avant toute réponse, y compris en flux. Sur WebSocket, un outil attend le retour au modèle de la connexion.
- Le serveur tente de rétablir le modèle de la connexion après chaque sélection temporaire. Si ce modèle reste indisponible, une demande explicite pour un autre modèle peut aboutir sans changer le modèle par défaut. Une erreur de restauration ne cache plus l’erreur initiale.
- La détection de `lm-resizer` ne tente plus d’écrire dans l’entrée fermée de la commande d’aide.
- Les introductions par URL suivent de nouveau les redirections en mode ordinaire. Les services de vision sur cette machine peuvent fonctionner sans clé dans Cowork.
- En mode local, un audit de dépendances refusé signale le refus. Les installations Lima, les tâches de recherche distantes et l’installation des dépendances des modèles de projet vérifient aussi le mode local au lancement.
- En mode local, les captures du navigateur intégré, l’installation automatique d’Ollama, les audits de dépendances, les téléchargements de médias et la préparation d’images Lima sont refusés avant le lancement. Le bac SSH accepte uniquement la boucle locale.
- En mode local, une connexion sans hôte explicite peut joindre la boucle locale IPv6. Pour envoyer une tranche de tampon UDP, attendre l’événement `connect`. Les commandes `buddy login xai` et `buddy install-gui` expliquent le refus avant toute ouverture du navigateur ou installation. Les outils intégrés refusent aussi les transferts Git courants et la publication d’images Docker. Les mises à jour et les demandes OAuth MCP indiquent le refus sans attendre. Browser Use accepte une adresse Ollama locale sans préfixe HTTP.
- **Accès au serveur.** Quand `CODEBUDDY_OWNER_USER_ID` est défini, l’agent et ses outils sont réservés au propriétaire et aux administrateurs, y compris sur WebSocket. Les autres utilisateurs conservent leurs sessions, mémoires et leçons, ainsi que le compagnon sans les outils ni les données du propriétaire. Enregistrer ou retirer un agent A2A demande `admin`. Modifier un workflow, une session ACP ou le canvas demande `tools:execute`. L’album, l’historique et la page d’état mobiles demandent `chat`. Un jeton sans sujet est refusé.
- **Sessions partagées.** Une personne autorisée sur une session en lit les échanges, secrets masqués, et peut en faire une copie à elle ; le dossier, les coûts, les résultats d’outils et la liste des invités restent à son propriétaire ; la modifier, y ajouter un message par `/api/sessions` ou la supprimer est réservé à son propriétaire. Une copie n’est plus partagée d’office.
- **État du serveur à distance.** Un appel de `/api/health` venu d’une autre machine ou d’un proxy reçoit la version, la révision et le dernier modèle servi. Les chemins d’installation, les services et les options actives ne sont montrés qu’à un appel direct depuis la machine.
- Si le dossier des extensions du profil ne peut pas être créé (disque en lecture seule, chemin occupé par un fichier), Code Buddy l’indique et continue sans les extensions de la place de marché. La session s’arrêtait auparavant.
- **Accès local sans jeton.** Avec l’authentification, l’album, l’historique et l’état mobiles demandent un jeton même depuis la machine. Sans authentification, une page web d’un autre port local doit être nommée avec son port dans `CORS_ORIGINS`. Ligne de commande, Cowork et extensions d’éditeur : rien à changer. Ne pas placer de tunnel TCP devant un serveur sans authentification ([guide](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/deployment.md)).
- **Missions partagées avec la flotte.** `peer.mission-exchange.describe` et `.rank` ne répondent plus rien sans `CODEBUDDY_PEER_EXCHANGE_ALLOW_BIDS=1`, comme `.offer`.
- **Boutons et commandes Telegram, Discord et Slack** : mêmes règles d’expéditeur que les messages. `/yolo` demande la portée la plus haute.
- **Node.js 22.23.4 au minimum** (2.2.0 acceptait Node 20). Le démarrage refuse une version plus ancienne.
- **Profil de travail.** Si vous utilisez `CODEBUDDY_HOME`, relancez `buddy login chatgpt` dans le profil choisi. Les anciennes sessions et les anciens identifiants restent accessibles avec le profil par défaut. Les outils de l’agent refusent les magasins privés du profil (sessions, sessions de pairs, base `codebuddy.db`, clés de flotte, identifiants), sans bloquer les fichiers d’un projet placé dans le profil. [Guide des profils](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/getting-started.md#choose-a-working-profile).
- **La configuration d’un dépôt ne s’exécute plus sans accord.** Les hooks, serveurs MCP, règles `permissions.allow`, plugins de confiance et `autonomy.json` d’un projet ne sont chargés que d’un dossier approuvé : question posée une fois en terminal, ou `buddy trust [dossier]` à l’avance. Hors terminal (`-p`, `buddy server`, flotte), ils sont ignorés avec un avertissement ; `CODEBUDDY_TRUST_PROJECT=true` les active pour un processus, par exemple en CI. `permissions.deny` s’applique toujours.
- **Un dépôt qui suit un fichier d’identifiants** (dans l’index ou HEAD) ferme le shell, Git et les lanceurs de build et de test ; les opérations natives de fichiers restent disponibles ([périmètre](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/securite/secret-suivi-2-3-1.md)).
- **Serveur** : `buddy server` et `buddy daemon` écoutent `127.0.0.1` par défaut ; `--no-auth` refuse une autre adresse (`CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK=true` pour forcer) et refuse les requêtes d’une page web étrangère.
- **Groupes Telegram, Discord et Slack** : seul un expéditeur appairé ou présent dans `allowedUsers` atteint l’agent.
- **Télémétrie désactivée par défaut** (`/telemetry on` pour l’activer, `DO_NOT_TRACK=1` la coupe toujours).
- `--api-key` et `--base-url` ne modifient plus la configuration enregistrée ; ajouter `--save-settings` pour les garder.
- `@browserbasehq/stagehand` et `pptxgenjs` deviennent des dépendances facultatives : les installer à part pour l’automatisation de navigateur Stagehand ou l’export PowerPoint.
- Sans `better-sqlite3`, le repli SQL ne traite que des `SELECT` simples (pas d’agrégats ni de jointures).

### Nouveautés

- `buddy provider use` choisit un [modèle local installé](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/providers.md#choosing-a-local-model). Un nom explicite reste enregistré avec un avertissement si nécessaire.
- `buddy models list` et `roles` affichent le choix du démarrage et sa [provenance](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/catalogue-modeles.md#lecture-du-choix-actif).
- Chaque fournisseur garde son adresse et son modèle. Le rôle rapide suit le [fournisseur actif](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/catalogue-modeles.md#lecture-du-choix-actif).
- Le catalogue est en anglais par défaut. `CODEBUDDY_LOCALE=fr` active le français.
- `buddy doctor --fix` conserve la liste personnelle de modèles et le fournisseur enregistré. Pour passer à Ollama, utiliser `buddy provider use ollama`.
- Dans un projet approuvé qui fixe déjà un modèle pour le même fournisseur, `buddy provider use` et `buddy provider model` mettent aussi à jour `.codebuddy/settings.json`. Le modèle fixé pour un autre fournisseur est conservé.
- Un modèle que vous nommez est toujours accepté, avec un avertissement si son nom est d’une autre famille ou inconnu : `-m`, `/model`, `/new`, `/switch`, menu, `buddy provider model`, `buddy provider use -m`. Un modèle sorti après cette version fonctionne sans fichier à modifier, aussi avec un abonnement ChatGPT ([règle](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/catalogue-modeles.md#lecture-du-choix-actif)).
- Un serveur donné par `--base-url` que Code Buddy ne connaît pas garde le modèle choisi avec `/model`, d’une session à l’autre, sans toucher à celui d’un autre fournisseur ([règle](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/catalogue-modeles.md#lecture-du-choix-actif)).
- Après le choix d’un fournisseur sans adresse (`claude-cli`, `agy-cli`), `buddy --setup` le garde si l’adresse reste vide. Entrée garde aussi le modèle déjà choisi à la même adresse.
- Le suivi des coûts compte les envois au fournisseur de secours.
- Si l’entrée se ferme, `buddy --setup` échoue sans enregistrer.
- Fournisseur `claude-cli` : passe par le binaire officiel `claude -p` et son abonnement.
- `/resume` dans l’interface : sélecteur des sessions récentes du projet (date, titre ou premier message, tours ; ↑/↓, Entrée, Échap) ou `/resume <id>` ; `/doctor` : diagnostic court (version, Node, clés présentes sans leur valeur, Ollama et ses modèles, modèle installé, chemins, permissions, MCP), chaque ligne OK, Attention ou Erreur avec sa correction. Réglages dans `~/.codebuddy/session-commands.json`.
- `buddy grill` et `/grill` : entretien par rondes qui aboutit à un `PLAN.md` après accord.
- `buddy trust`, `buddy security audit [--fix]`, `buddy config set|patch|unset`.
- `buddy research ingest` accepte les flux RSS/Atom, les dépôts GitHub et les modèles Hugging Face ; `buddy deploy run` (simulation par défaut) ; `buddy figma import`.
- Prompts système `architect` et `code-reviewer` livrés avec le paquet (`buddy --list-prompts`).
- Mode strict des hooks (`CODEBUDDY_HOOKS_STRICT=true`), découverte MCP compacte sur activation explicite.
- Cowork : nouvelle navigation à cinq destinations, versions et annulation par session ; l’application affiche la version 2.4.0 (au lieu de « v1.0.0 ») et le fil d’Ariane nomme les Paramètres quand ils sont ouverts.

### Corrections notables

- Sous Windows, les fichiers protégés du projet et les fichiers d’identifiants le restent quand on les désigne par leur nom abrégé. Un dossier temporaire ou de travail désigné ainsi reste accessible.
- Sur une machine Windows chargée, le contrôle Git qui précède chaque commande dispose de 20 secondes au lieu de 5.
- Le bac à sable Docker surveille les créations tardives et réessaie les retraits en cas de panne passagère. À la fermeture, il limite le temps consacré à chaque appel pour pouvoir traiter les autres conteneurs. Il signale les retraits abandonnés et conserve le résultat de la commande.

- Dossier de session : une session ouverte sur un projet reste dans ce projet pour tous les outils, même quand l’application a été lancée ailleurs ou dans un dossier parent (`--add-dir` pour en ouvrir un autre). Après `cd`, les outils suivent le dossier courant. Dans une telle session, l’agent ne gère plus les tâches planifiées, communes à toute la machine : utiliser `buddy cron` dans un terminal. Il en va de même après un `cd` approuvé vers un autre projet, jusqu’au retour.
- `understand_video` décide une seule fois si sa source est un fichier, une adresse ou une vidéo YouTube. Un fichier local dont le chemin ressemble à un lien reste local, aussi avec `visual` et `cloud`. Les liens collés depuis un texte Markdown sont reconnus. La source d’un fichier est rendue en chemin absolu. Les liens symboliques et les chemins protégés suivent la règle des autres outils de lecture.
- `computer_control` applique partout la règle de lecture de `view_file` aux documents qu’il ouvre, y compris pour les modifier, macros comprises. « Enregistrer sous » accepte un modèle en lecture seule.
- Contrôle qualité : quand aucun fichier n’a changé, la réponse de l’agent n’est plus remplacée par celle d’une relance. Seules comptent les modifications réussies depuis la dernière demande.
- Tâche de code avec des fichiers de données : `npm run <script>` (aussi `yarn run` et `pnpm run`) seul ou à côté de simples lectures, s’exécute dans le bac à sable, où ces données restent en lecture seule, au lieu d’être toujours refusé.
- Garde de boucle : relancer la même commande après une modification réussie ne compte plus comme une répétition. La limite reste la même sans modification, et une même erreur qui revient malgré les modifications donne un avertissement, puis arrête le tour. Les heures et les durées affichées ne comptent pas comme une différence.
- Shell : la garde des fichiers d’identifiants juge un nom relatif dans le dossier de la session, et non dans celui où l’application a été lancée.
- Une lecture simple (`cat`, `head`, `tail`, `wc`) d’un fichier que `view_file` montre déjà n’est plus refusée à cause d’un mot dans son nom, comme `config/production.json`.
- `--base-url` vers un serveur local ou du réseau privé suffit avec `-m`, sans clé.
- Clés et adresses : une clé ne part qu’à l’adresse de son propre service, pour toutes les fonctions annexes (texte, image, vidéo, serveur, A2A, JSON-RPC, LSP). Une adresse réglée sans sa clé est refusée avec un message qui nomme la variable. **À vérifier** : `CODEBUDDY_VIDEO_ANALYSIS_API_KEY` demande maintenant `CODEBUDDY_VIDEO_ANALYSIS_BASE_URL`.
- `CODEBUDDY_LOCAL_ONLY` : seul cet ordinateur est accepté. Un Ollama distant, un nom `.local` ou une adresse du réseau privé est refusé, aussi pour le repli entre fournisseurs.
- **À vérifier** : `buddy server` répond avec le modèle enregistré pour son fournisseur, comme la ligne de commande. Avec une clé cloud, il prenait toujours le modèle par défaut. La variable du fournisseur (`OPENAI_MODEL`…) passe avant.
- Un modèle enregistré par `buddy --setup` avec l’adresse d’un serveur n’est plus envoyé à un autre fournisseur. Changer de fournisseur ou d’adresse garde le modèle du précédent.
- Une commande sans session (`flow`, `research`…) avec `--base-url` et `-k` d’un fournisseur connu utilise le modèle par défaut de ce fournisseur, comme `buddy -p`.
- `/new <modèle>` change le modèle de la session en cours. Il annonçait le changement et gardait l’ancien modèle.
- Une session sur un serveur de cette machine ou du réseau privé ne contacte plus models.dev, même déclaré par `OPENAI_BASE_URL`. Seuls un menu de modèles d’un service en ligne et `buddy models refresh` lisent ce catalogue.
- Une étiquette Ollama nommée seule (`qwen3:8b`) n’est plus envoyée à OpenAI ni à Gemini, et `/model gpt-oss:20b` est accepté avec Ollama.
- `buddy doctor --fix` ne remplace plus une adresse enregistrée par `buddy --setup` ou `--save-settings`, et `buddy doctor` signale une clé enregistrée pour une autre adresse.
- `GROK_MODEL` ne remplace plus le modèle d’un autre fournisseur ni celui choisi avec `-m` ou `/model` dans les fonctions annexes et le serveur ; un avertissement dit quelle variable utiliser. **À vérifier** : `buddy server` avec Ollama lit `OLLAMA_MODEL`.
- Plusieurs sessions dans un même processus (serveur, tâches planifiées, agents secondaires) gardent chacune leur fournisseur et leur modèle.
- Les fonctions annexes suivent le modèle, l’adresse et la clé de la session, pris ensemble : sous-agents, `/think` et `reason`, `/agents`, `/swarm`, `/team`, réparation automatique, `/parallel research`, scripts, OCR par un modèle, analyse vidéo, agent du serveur MCP, tâches planifiées. Avec Ollama, ChatGPT ou un autre fournisseur, elles demandaient un modèle Grok ou refusaient sans `GROK_API_KEY`. Une vraie absence de fournisseur donne un message qui dit quoi régler, jamais un autre fournisseur ([règle](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fournisseur-auxiliaire.md)).
- Le modèle par défaut d’un fournisseur se règle à un seul endroit (`~/.codebuddy/models/provider-models.json`) pour la CLI, le démarrage guidé, la flotte et le serveur. Les défauts livrés restent les mêmes, sauf le démarrage guidé de Gemini : `gemini-2.5-flash`, car `gemini-2.0-flash` est arrêté par Google. Sans choix de votre part, Ollama et LM Studio utilisent un modèle réellement installé.
- Nouveaux modèles : `/model` et Cowork proposent la liste réelle du fournisseur en cours, lue à l’ouverture du menu, et un modèle sorti après cette version fonctionne avec le contexte, la sortie, la vision, les outils et le prix annoncés par son fournisseur ou par le catalogue public models.dev. Rien ne change le modèle choisi. Un prix inconnu s’affiche « unknown » au lieu de 3 $ / 15 $. Un seul fichier permet de tout régler, et `buddy models show` donne la provenance de chaque valeur ([règle](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/catalogue-modeles.md)).
- Cowork : les listes et les défauts viennent des mêmes données que la CLI, et le menu de l’en-tête ne propose que les modèles du fournisseur de la session.
- Une clé ou une connexion trouvée sur la machine ne sert plus qu’avec son propre service. Avec `--base-url`, `git commit-and-push`, `/grill`, `buddy try`, `models refresh`, les commandes sans session (`goal`, `loop`, `dev`, `research`, `flow`, `papers`, `acp`…), ou un alias ou un profil qui nomme une autre adresse, donner la clé avec `-k` ; sinon la commande s’arrête sans rien envoyer. **Changement pour `--profile` et `baseURL` dans `config.toml`** : la clé de `GROK_API_KEY` ou la clé enregistrée n’accompagne plus l’adresse d’un autre service. Un profil peut écrire `provider` à côté de `baseURL` pour utiliser la clé de ce fournisseur ; la clé d’environnement du service qui a cette adresse est reconnue seule, et un serveur local ou privé n’en demande pas. Une clé enregistrée garde l’adresse pour laquelle elle a été enregistrée, même après `--save-settings`, `buddy onboard`, `buddy --setup`, `buddy doctor --fix`, `buddy provider use` ou `GROK_BASE_URL`. **À faire si une version plus ancienne a enregistré votre clé** : quand rien ne dit à quel service elle est, elle n’est plus envoyée et un message demande de la saisir une fois de plus. Un profil peut aussi nommer une connexion par abonnement (`chatgpt`, `xai`) ou un fournisseur dont la clé est enregistrée. `/grill`, `buddy grill` et `--list-models` suivent maintenant `--profile`, et les commandes sans session suivent aussi `--base-url`, `-k`, les alias et `config.toml` au lieu de les ignorer.
- `buddy provider use claude-cli` et `agy-cli` ne s’arrêtent plus sur une erreur, et la session suivante les utilise quand aucun autre fournisseur n’est trouvé.
- **Dossier de projet non approuvé** : son `.env` et les réglages de son `.codebuddy/` ne sont plus appliqués, sauf l’affichage (`theme`, `[ui]`). Une ligne par fichier le dit. Un dossier approuvé garde son comportement. Un modèle choisi avec `buddy provider model` ou `/new <modèle>` dans un dossier non approuvé est enregistré dans vos réglages personnels.
- Un modèle Ollama avec étiquette (`deepseek-r1:8b`, `mistral:7b`) reste sur Ollama, même si un fournisseur distant porte le même nom de famille.
- Un numéro de PR, un nom de branche, un texte lu à voix haute ou une notification reçus d’un canal ne passent plus par un shell.
- WebChat : chaque page a sa propre conversation, retrouvée après un rechargement, avec la réponse en cours.
- WebChat : un visiteur connecté mais jamais admis n’empêche plus le canal de s’arrêter.
- Mémoire et leçons : une clé d’API reconnue n’est plus enregistrée, et les souvenirs d’un projet n’apparaissent plus dans un autre.
- Un fichier de réglages ou d’identifiants abîmé est conservé dans une copie `.corrupt.<date>` avant d’être remplacé ; un journal n’est plus remplacé par une copie plus courte.
- Modèles : le fournisseur enregistré passe avant la famille que le nom évoque. `qwen3:8b` ou `llama3.3:70b` restent sur LM Studio, vLLM, Lemonade, OpenRouter ou Ollama Cloud quand ils sont enregistrés, et `org/modele` n’est plus pris pour un modèle Ollama.
- Telegram, Discord et Slack : après un redémarrage, le message de groupe d’une personne déjà appairée n’est plus ignoré.
- Sessions : plus de messages perdus entre deux écritures simultanées ; un message ajouté depuis un autre appareil reste quand la conversation est enregistrée ; une session occupée par un autre processus est attendue quelques secondes. Base SQLite : une migration interrompue est annulée, et une base restée bloquée est réparée.
- Délégations isolées dans le CLI. En cas d’échec, le résultat affiche la cause et le chemin du worktree conservé. Après Échap, Ctrl+C ou SIGINT, le terminal indique où retrouver les modifications de l’enfant. Les requêtes des enfants sont comptées dans le coût de la session.
- Édition de fichiers : `str_replace` et `multi_edit` refusent un texte présent plusieurs fois au lieu de modifier la première occurrence ; les fins de ligne et l’indentation sont conservées.
- `buddy -p -m <modèle>` pose bien le modèle demandé ; `buddy -p` sort en code 1 quand le garde-boucle arrête le tour.
- Cache de prompt : le préfixe envoyé reste stable d’un tour à l’autre (89,5 % des jetons d’entrée lus en cache sur la mesure de 2.3.0).
- Claude 5.5 : modèle par défaut `claude-sonnet-5-5`, paramètres refusés par ces modèles retirés.
- Modèles OpenAI (famille GPT-6) : défauts remplacés par `gpt-6.1-terra` (défaut), `gpt-6-luna` (rapide), `gpt-6.2-sol` (raisonnement et architecte) et `openai/gpt-6.1-terra` (onboarding OpenRouter) ; tarifs officiels vérifiés ajoutés dans `src/config/data/model-prices.json` ; `acceptsTemperature: false` et vision déclarés pour GPT-5/GPT-6 ; paramètres API adaptés dans `OpenAIProvider` et routage vers `/v1/responses` pour les appels avec outils de `gpt-5.6`/`gpt-6+` sur l’API officielle OpenAI.
- Sur Ollama, une commande ponctuelle (`buddy dev explain`, `research`, `flow`) avec `CODEBUDDY_PROVIDER=ollama` utilise le modèle enregistré par l’accueil au lieu du modèle par défaut du catalogue ; `buddy dev explain` sort en code 1 quand le tour échoue.
- `buddy server` avertit au démarrage quand le modèle Ollama retenu n’est pas installé, et ne démarre le pont canal→A2A que si un canal est connecté.
- Aperçu de confirmation d’une commande shell : plus de « No changes detected. » ; en-têtes de diff sans double barre pour un chemin absolu.
- Matrix : le bot ignore l’historique des salons qu’il rejoint, puis reçoit les nouveaux messages même s’ils viennent d’autres serveurs. Un filtre propre à chaque client évite les rejeux dus au cache de Synapse au démarrage et à la reconnexion après une erreur de synchronisation.
- Paquet npm : plus de tests compilés dans `dist/`. Attestation renforcée de la candidate installable (C001) : `codebuddy-runtime.json` atteste désormais l’empreinte SHA-256 des binaires CLI (`distribution.bins`), `check:package` contrôle la provenance du manifeste et des binaires (`--strict-provenance` dans `prepack`), `buddy runtime status [--json] [--expected-version …] [--expected-revision …] [--check]` affiche l’identité et les écarts entre paquet, manifeste, code exécuté et guide d’installation, `npm run verify:candidate` (`scripts/verify-candidate-package.mjs`) vérifie le tarball, l’installation isolée et une fixture de manifeste divergent, et `.github/workflows/release.yml` empaquette et vérifie le tarball avant publication avec `--provenance` et empreinte `.tgz.sha256`. `Dockerfile` aligné sur `2.4.0`.
- Gros projets : une demande de code échouait dès que le projet dépassait 20 000 entrées (« project scan limit exceeded »), y compris avec un simple `.venv/` ignoré par Git. Dans un dépôt Git, la protection des données utilisateur s’appuie maintenant sur `git ls-files` et n’examine plus ce que Git ignore, sauf les fichiers de données ignorés, qui restent protégés. Les dossiers de dépendances et de construction (`.venv`, `venv`, `target`, `__pycache__`, `.next`, `.tox`…) ne sont jamais parcourus. La limite passe à 100 000 entrées (`src/config/data/user-data-scope.json`), `CODEBUDDY_USER_DATA_SCAN_LIMIT` la règle, et le refus la nomme.
- `buddy install-gui` n’annonce plus une interface qu’il n’a pas installée. Depuis le paquet npm (sans `cowork/`), il s’arrête tout de suite en code de sortie 1 et explique que Cowork s’installe depuis les sources ou une AppImage. Depuis les sources, un échec d’electron-rebuild, un exécutable Electron absent ou une construction ratée arrêtent aussi la commande, sans la ligne « installed successfully ». Il n’installe plus Electron à la racine du paquet et construit Cowork par `npm run build:vite`.
- Dialogue de confirmation d’une modification : l’aperçu dit « Proposed change to … » tant que rien n’est écrit, et non plus « Updated … », qui faisait croire à une écriture déjà faite, même après un refus. « Updated » reste le résultat après l’écriture (`str_replace_editor`, remplacement de lignes, insertion, `multi_edit`).
- Restauration de checkpoints (`/restore`, `/undo`, `/redo`) : lorsqu’un fichier modifié par l’agent a ensuite été retouché par un tiers (contenu ou permissions POSIX), la restauration préserve ses octets et son mode au lieu de les écraser (y compris après un appel d’outil en échec, un auto-checkpoint ou la restauration du point de sécurité), crée un point de sécurité préalable conservé lors des checkpoints suivants et affiche son identifiant ainsi que la liste des fichiers en conflit.

Le détail suit : d’abord les changements faits après la candidate 2.4.0-rc.1, puis la candidate elle-même et 2.3.0.

### Apprentissage

- Quatre options indépendantes, éteintes par défaut, mesurent les oublis d’outils (`CODEBUDDY_TOOL_SELECTION_FEEDBACK`), attendent la rétrospective (`CODEBUDDY_LEARNING_FINALIZE`), rappellent les leçons après une erreur (`CODEBUDDY_LESSON_ERROR_RECALL`) et relient les présentations aux résultats (`CODEBUDDY_LESSON_OUTCOMES`). Aucun reclassement des outils ni retrait automatique.
- Une récupération exige une réussite ultérieure du même outil dans la même séance, y compris au tour suivant. Un refus ou une annulation ne compte pas comme un échec à rattraper. La rétrospective vérifie que la recherche précède bien la lecture.
- La fin d’une exécution imbriquée rend la main au journal encore ouvert. Avec la finalisation activée, quitter l’interface laisse la rétrospective se terminer et les journaux, artefacts et index masquent les valeurs sensibles. Les exports appliquent aussi ce filtre aux anciens journaux avant de couper les extraits.

### Corrections et changements de compatibilité

- L’outil `git` vérifie séparément l’auteur et le committer selon les priorités de Git, y compris les clés `author.*`, `committer.*` et les réglages `GIT_CONFIG_*` de l’opérateur. Seules les valeurs effectives comptent. Les inclusions actives, le dépôt et le worktree peuvent faire refuser une identité, sans jamais la fournir. Le refus indique comment retrouver et corriger le réglage, sans en citer la valeur. Voir [l’identité Git native](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/security.md#native-git-identity).
- Ce contrôle précède l’indexation par `autoCommit`, le commit, la création d’une remise et tout `pull` susceptible de créer une fusion. Il s’applique aussi aux avances rapides, car la décision précède le téléchargement. Un `cherry-pick` avec commit conserve l’auteur et vérifie uniquement le committer.
- Le recensement des données utilise de nouveau les configurations Git système et globale, notamment `safe.directory` et `core.longpaths`. Il ignore `core.worktree` et `core.excludesFile`, y compris dans le dépôt, ainsi que le fichier d’exclusions par défaut de Git (XDG). Les fichiers exclus uniquement à ces endroits comptent dans la limite de parcours. Les règles `.gitignore` restent actives et les données des dépôts imbriqués dans un dossier ignoré restent protégées.
- Le recensement et l’outil `git` résolvent les chemins de `GIT_CEILING_DIRECTORIES` avant la recherche du dépôt, y compris les noms courts de Windows. Le recensement écarte les autres variables `GIT_*` héritées. Sous Windows, le filtre ignore la casse.
- Pour les opérations sur l’arbre de travail, l’outil `git` reprend aussi `core.autocrlf`, `core.eol`, `core.safecrlf` et, sous Windows, `core.longpaths` des configurations système et globale, sans suivre leurs inclusions. Les réglages du dépôt restent prioritaires et Git applique les règles de `.gitattributes`. Les autres réglages système et globaux restent désactivés, notamment `safe.directory` et les réglages de proxy ou de certificats. Les hooks restent désactivés. Les `pull` et `push` par SSH échouent. En HTTPS, une opération qui dépend d’un assistant d’identifiants ou d’une saisie interactive échoue aussi. L’accès anonyme reste possible.
- Sans `--apply-edits`, `buddy autonomous-code` ne crée ni ne répare de point de reprise, même avec `--run-id` ou le préréglage de nuit. Pour continuer après un premier aperçu, relancez la tâche avec `--task-file`. Les sauvegardes lisibles restent utilisables en mémoire.

- **Changement de compatibilité** pour `buddy autonomous-code`. Pour appliquer des modifications, ajoutez `--apply-edits` à chaque reprise par `--resume`, `--resume-from-manifest`, `--supervise-from-manifest` ou `--recover-from-supervision`. Les commandes de contrôle enregistrées peuvent elles aussi modifier des fichiers : elles ne partent qu’avec `--run-verification` ou `--apply-edits`. Sans action demandée, la commande s’arrête et indique les drapeaux possibles. Les commandes de reprise écrites dans le manifeste contiennent déjà ces drapeaux.
- L’aperçu d’une reprise vérifie les fichiers déjà écrits et montre les modifications restantes. Réutiliser un identifiant pour un aperçu préserve les diagnostics de nuit existants. Un aperçu ou de simples contrôles sur un travail enregistré avec application, y compris en supervision et en récupération, ne changent ni le manifeste, ni le journal, ni la fiche de reprise, et n’appellent pas la flotte. La preuve d’une nuit complète reste donc valable. Seuls les fichiers que vous nommez sont écrits. Préparer une proposition sur un travail de contrôle enregistré garde aussi ses fichiers, comme une reprise dont le point de reprise est abîmé.
- `buddy autonomous-code` ne crée plus de fichier d’apprentissage dans le dépôt depuis lequel il est lancé. Ce fichier apparaissait même pour un aperçu et bloquait ensuite toutes les reprises.
- **Changement de compatibilité** pour `buddy autonomous-code`. Le crochet `AfterRunComplete` se lance dans le dépôt du contrat uniquement si cet appel a appliqué des éditions autorisées avec `--apply-edits`, sans échec ni retour arrière. Les autres commandes ne changent pas.
- `buddy autonomous-code --resume` garde les contrôles, l’approbation exigée et les budgets du travail enregistré. Avant, il les perdait et pouvait annoncer « prêt » alors que des modifications attendaient. Un préréglage nommé à la reprise ne relève plus ces budgets : seules les options explicites les changent.
- `buddy autonomous-code` ne remise plus les modifications d’un travail interrompu sur Code Buddy lui-même quand vous le reprenez. Sans `--apply-edits`, il ne change plus de branche. Une branche `tmp-self-improve-*` existante n’est jamais remplacée.
- `npm run validate` construit d’abord le produit, vérifie qu’il vient du commit courant, puis essaie la première heure d’utilisation sur ce produit. Lancé seul, l’essai utilise encore les sources.
- Si Cowork reste ouvert après son nettoyage, il se ferme seul au bout de 5 secondes et écrit la raison dans son journal. Aucun programme extérieur ne l’arrête : si l’application ne répond plus du tout, il faut la forcer à quitter. La construction pour Mac exige maintenant l’icône de barre des menus dans ses deux tailles.
- **Changement de compatibilité** pour les hooks de commande. Code Buddy n’insère plus aucune valeur dans une commande : un modèle avec `${file}`, `{file}`, `{files}`, `{command}`, `{{file}}`… est refusé avant le lancement, même sans valeur pour cet événement. Lisez la valeur dans un script, par exemple `node .codebuddy/hooks/lint.cjs` avec `JSON.parse(process.env.HOOK_INPUT).file`. Sous Windows, une commande de hook qui contient `%` ou `!` est refusée, quel que soit le texte : `cmd.exe` pouvait y mettre une valeur. Exemple complet dans `docs/hooks.md`.
- **Changement de compatibilité** pour les hooks intégrés `lint-on-edit`, `format-on-edit` et `test-on-edit`. Ils lancent ESLint, Prettier ou Jest du projet sans shell ni npm, et refusent un fichier hors du projet. `test-on-edit` ne passe plus par `npm test`.
- Un hook `script` se lance sans shell et doit être un fichier du projet. La question de confiance l’affiche.
- **Changement de compatibilité** pour `/fix`, `/lint`, l’essai de fichiers dans Cowork, l’analyse et les tests automatiques et les tests d’un fichier généré. Un nom de fichier comme `a$(commande).ts` ou `--config=x.js` n’est plus lu comme une commande ni comme une option. Les outils se lancent sans shell avec le chemin absolu du fichier. Un fichier hors du projet, un dossier et un fichier protégé sont refusés ; `/lint` accepte encore un dossier. Un script `npm test` de composition inconnue ne reçoit plus de fichier depuis Cowork.
- Ces moteurs utilisent ESLint, Prettier, Jest, Vitest ou Mocha installé dans le projet ou à la racine de son dépôt Git, et ne téléchargent plus un outil absent. Un paquet installé hors du dépôt par un lien est refusé, y compris si tout `node_modules` est un lien. Les outils reçoivent l’environnement filtré du shell, sans clés ni jetons, et ne se lancent pas si le dépôt suit un fichier d’identifiants.
- Les essais lancés par Cowork, avec ou sans fichier et depuis son catalogue, suivent ces mêmes règles. Un dossier de `PATH` ou un programme dont le chemin passe par le dépôt, même par un lien, est ignoré, et l’outil reçoit ce `PATH` réduit. Seule exception : les programmes de l’environnement Python activé (`VIRTUAL_ENV` ou `CONDA_PREFIX`). `/fix` traite aussi les noms avec accent, espace ou guillemet. `/test` garde son ancien lancement.
- **Changement de compatibilité** pour `/lint fix` avec ESLint, Ruff et RuboCop. Code Buddy leur donne la liste des fichiers à corriger, jamais un dossier : des fichiers ordinaires du projet, avec une extension connue, sans lien, sans fichier protégé ni fichier ignoré par Git. Pour une autre extension, comme `.vue`, nommez le fichier. `cargo fix` et `golangci-lint` n’acceptent pas de liste : ils sont refusés si un lien de source ou de dossier sort du projet. Code Buddy ne contrôle pas ce qu’un outil écrit de lui-même, par exemple par un greffon ou un module Rust déclaré avec `#[path]`.
- **Changement de compatibilité** pour `@git log`, `@git diff` et `@git blame`. Une option comme `--output` ou un signe `>` dans un message pouvait écrire un fichier hors du projet. Git se lance maintenant sans shell, avec une liste d’options permises écrites en entier (`-p`, `--stat`, `--since`, `--author`, `--grep`, `--cached`, `-L`…) et seulement des chemins du projet. Le reste est refusé et le message d’erreur donne la liste. Les formats `%G…`, qui lancent le programme de signature, et les formats nommés dans la configuration sont refusés. Une option qui attend une valeur la refuse vide. Les guillemets gardent les espaces. `@git log`, `@git diff` et `@git blame` demandent un dépôt Git, s’arrêtent après 30 secondes et, comme l’outil `git`, sont refusés si le dépôt suit un fichier d’identifiants. Ils ne lancent plus de programme choisi par la configuration du dépôt (filtre, signature).
- **Changement de compatibilité** pour `lint_project`, `format_project`, `test_runner` et `build_project`. Ils suivent les mêmes règles que `/lint` : ESLint et Prettier doivent être installés dans le projet ou son dépôt, sans lien vers l’extérieur, `npm` ne vient pas du projet, et les outils reçoivent l’environnement filtré, sans clés ni jetons. Un script de construction ou d’essai qui lit une clé dans l’environnement ne la reçoit donc plus. Quand l’outil ne démarre pas, l’erreur dit pourquoi.
- Les outils du projet ne reçoivent plus les variables `GIT_*` et `NPM_CONFIG_*` de votre terminal (sous Windows, quelle que soit la casse du nom) : placez ces réglages dans `.npmrc` ou dans la configuration de Git. Le contrôle des fichiers d’identifiants suivis ne lance plus un `git` du projet placé dans `PATH`.
- Le script de suggestion de fichiers reçoit votre recherche comme dernier argument, sans qu’un shell la lise. Une recherche comme `--aide` peut donc être une option pour ce script. La commande vient de vos réglages : elle garde tout l’environnement et n’est pas limitée au projet. Sous Windows, elle doit lancer un `.exe`, par exemple `node script.cjs` ; un `.cmd` ou un `.bat` ne se lance plus. Comme pour `cmd.exe`, seul le guillemet double y garde les espaces ; une apostrophe dans un chemin est une lettre.
- Dans un grand projet, le démarrage n’attend plus la lecture de tous les fichiers : Code Buddy déduit le style du code de 200 fichiers répartis dans le projet.
- `git branch --show-current` ne demande plus d’accord : cette commande affiche seulement le nom de la branche.
- Quand une commande demande votre accord, la question dit maintenant, avant votre réponse, si elle nomme un secret ou si l’analyse PowerShell a dépassé 4 secondes. Les décisions et le délai ne changent pas.
- **Windows, analyse des commandes PowerShell** : elle ne parcourt plus tous les modules installés sur la machine. Avec beaucoup de modules, elle dépassait son délai de 4 secondes et la commande demandait un accord.
- `buddy spec next --story <id>` reprend une story déjà en cours quand vous la nommez. La commande conseillée est complète : une vérification par `--verify`, avec ses guillemets et vos autres options. Au terminal, l’accord demandé avant de modifier le dossier courant s’affiche ; la commande se terminait sans rien dire.
- Quitter Cowork ne perd plus un message de la conversation partagée quand la voix ou Telegram écrit au même moment. Le message en attente est gardé sur le disque dès le début de la fermeture et ajouté une seule fois au lancement suivant. Si la fermeture dure, une notification le dit.
- Les bacs Linux démarrent en présence d’un lien vers un secret absent, d’un lien vers un dossier ou de `/var/run/user`. Les identifiants d’un dossier `.aws`, `.ssh`, `.kube` ou `.gnupg` du projet sont masqués à toute profondeur.
- Un refus de l’opérateur reste valable quand les options sont regroupées, déplacées ou abrégées et quand un chemin est écrit autrement. Un changement de dossier dont la destination n’est pas écrite demande un accord.
- Le cache des symboles masque les chaînes associées aux noms sensibles simples ou composés, y compris dans les signatures et les types en union. Les nombres, les booléens et les types de retour publics restent lisibles.
- Sous Windows, un démarrage tardif ne lance plus de commande après expiration du délai. En cas de dépassement du tampon, la commande rend les sorties déjà reçues et signale `ENOBUFS`. Un dossier absent ne désactive plus le superviseur et un hook qui quitte avec succès peut ignorer son entrée.
- La recherche Windows distingue une exclusion de dossier pointé ou imbriqué suivie d’un motif générique d’une inclusion contenant une virgule littérale.
- Sous Windows, les commandes restent disponibles si le superviseur ne peut pas démarrer. Code Buddy signale le repli une fois par processus et utilise `taskkill /T` pour arrêter les descendants encore rattachés au parent. Une commande lancée ne repart pas.
- Les annulations des fournisseurs CLI conservent leur cause et attendent la fin du processus dans une limite de temps. La narration attend également l’arrêt après expiration du délai.
- Le cache des symboles filtre les valeurs privées dans toute la structure. Une fin de bloc isolée après un bloc fermé laisse les lignes publiques visibles. Un début sans fin protège la suite du fichier, même en commentaire.
- La recherche vérifie les fichiers UTF‑8 et UTF‑16 avec marque d’encodage et reconnaît les listes de dossiers Windows. Les diagnostics d’édition ignorent les lignes blanches et l’indentation pour calculer la ressemblance. Les noms de scripts comme `next-auth:check` restent visibles.
- Le journal d’apprentissage et les exports filtrent les valeurs privées avant la mise en texte et la coupe, y compris les noms de champs, le JSON imbriqué, les tampons et les blocs de clé incomplets. Le texte public voisin reste lisible.
- Le contrôle et l’extraction TAR utilisent le même exécutable système et le même contenu. Une modification de l’archive ou un inventaire ambigu interrompt l’opération.
- Les commandes à durée limitée partagent la procédure d’arrêt. Sous Windows, un Job Object suit les descendants après la fin du parent et distingue un délai d’une sortie 1. Le premier lancement tente d’utiliser le compilateur local du .NET Framework.
- Les crochets de commande et HTTP respectent les refus explicites dans les deux modes. Le mode strict bloque aussi les erreurs de transport et les réponses illisibles.
- La fermeture d’une exécution imbriquée restaure le journal encore actif. Les compteurs de récupération suivent le projet et la séance du tour, en excluant les annulations.

- La recherche et les aperçus d’édition masquent les lignes privées à partir du fichier entier. Les résultats publics restent visibles dans les limites demandées. Le diagnostic d’une édition récupérée indique la ligne modifiée.
- La recherche respecte les virgules dans les chemins et les jokers Windows. L’audit de licences signale les manifestes liés et les chaînes de liens de lanceurs, tout en comptant les espaces de travail pnpm.
- Les aperçus préservent les noms de scripts npm et les URL publiques voisines. Les longues déclarations TypeScript sont analysées en un seul passage.

- Une commande qui ferme son entrée trop tôt ne fait plus tomber la séance. Sous Windows, à l’expiration du délai, les crochets arrêtent l’arbre lancé et libèrent les flux. En mode strict, les erreurs et expirations bloquent l’action.
- Les archives TAR utilisent le binaire système de Windows et de macOS avec les options de bsdtar.
- Les aperçus masquent les valeurs ambiguës de `package.json` et les blocs de clés privées avant de découper une recherche, une lecture, une comparaison ou un journal de processus. Les commandes et références npm reconnues, les imports CDN et les adresses voisines en JSON ou HTML restent lisibles.
- La recherche respecte les virgules échappées dans les sous-dossiers. L’audit des licences reconnaît les lanceurs derrière un dossier parent lié et signale les liens vers un manifeste. Les hooks de commande reçoivent aussi `HOOK_INPUT` sous Linux et macOS.

- Sous Linux, extraire une archive TAR sans remplacer les fichiers existants fonctionne de nouveau : GNU tar refusait la combinaison d’options employée.
- Les aperçus préservent les URL publiques et les libellés `key`, filtrent aussi les résultats structurés et excluent le contenu des clés privées de la recherche. Les listes de dossiers Windows et les caches sans paquet sont mieux reconnus.
- Les aperçus masquent les identifiants d’URL et les valeurs `key` ambiguës avant de découper les extraits. Les clés de traduction contextualisées et les versions npm restent lisibles. Le filtrage couvre aussi les résultats structurés et les colonnes CSV.
- La recherche et le décompte des fichiers respectent les listes mixtes de dossiers Windows. L’audit de licences signale les caches et lanceurs non vérifiables. Les comptes ESLint portent sur les fichiers visibles et une erreur filtrée conserve le statut d’échec.
- Sous Windows, les hooks de commande préservent les chemins entre guillemets et refusent les substitutions ambiguës. L’apprentissage conserve une copie des états endommagés avant de les reconstruire.
- À la fermeture de Cowork, une erreur est journalisée et les autres étapes de nettoyage se poursuivent.

- La sélection respecte les catégories exclues et distingue mieux les verbes français et anglais. Les aperçus filtrent aussi les données structurées et les recherches incomplètes signalent leur échec.
- Cowork arrête les cycles autonomes dès la sortie, protège les sessions occupées de l’archivage et écarte les réponses tardives des favoris et de la dictée. Une tâche distante ne reprend plus le sondage après une demande d’annulation.
- L’analyse des commandes tient compte des commentaires imbriqués et des remontées vers la racine. Les journaux masquent les causes trop profondes. Les chemins relatifs du projet et la réparation des droits reconnaissent mieux les liens système protégés.

- Les aperçus masquent mieux les valeurs sensibles et signalent les limites de recherche, de comparaison et d’audit des licences. La recherche d’outils reconnaît mieux l’export de documents.
- Cowork vérifie de nouveau les sessions avant archivage, signale les échecs et attend la fin d’une réponse pour proposer le favori. Les fenêtres d’archivage et de saisie vocale suivent la langue choisie.
- Cowork ignore les événements tardifs après annulation d’une tâche distante. À la fermeture, il refuse les nouveaux cycles autonomes et poursuit le nettoyage même si le navigateur n’a pas fini de démarrer.
- La sélection et la recherche d’outils reconnaissent mieux les demandes en français et en anglais, les pluriels et X. L’aide signale une option éteinte même si une autre fonction correspond aussi à la demande.
- La mémoire protège les fichiers illisibles et conserve les étiquettes lors de l’archivage. La restauration distingue un dossier absent d’un dossier illisible. Les chemins relatifs, les exclusions d’archive, l’analyse des commandes et le nettoyage des erreurs sont corrigés. L’audit laisse les liens de côté et `buddy speak` essaie les lecteurs de secours.
- Cowork reconnaît « étude complète » et signale les validations en attente. Les captures annulées restent écartées, les favoris en échec gardent leur état et les tâches distantes cessent leurs tentatives après dix minutes de sondage.
- Documentation de sécurité : seules les protections réellement branchées sont décrites.
- Reprises de relecture : fichiers de mémoire rechargés avant toute réécriture ; cibles racine et dossier personnel reconnues entre guillemets ou avec joker ; cause des erreurs nettoyée et conservée ; réglages `auth_*` courants lisibles dans les exports ; une règle d'autorisation prioritaire ne redemande plus ; `security-audit --fix` laisse les liens symboliques.
- Mémoire : les entrées promues restent lisibles sans doublon ; un fichier illisible arrête les écritures sans bloquer les lectures et se dit « illisible » ; un fichier abîmé est copié avant réécriture ; une nouvelle valeur et les candidats restants ne sont plus perdus.
- Commandes : une copie de descripteur ne découpe plus une commande autorisée ; les substitutions sur plusieurs lignes et tous les arguments d'`eval` sont vérifiés ; la suppression récursive de la racine ou du dossier personnel est reconnue où qu'elle soit.
- Règles et dossiers : les exclusions et confirmations `**` couvrent toutes les profondeurs ; un dossier système ou d'identifiants sous un autre nom reste protégé ; un nom de fichier d'essai ne masque plus le reste d'une commande.
- Secrets : davantage de clés et de mots de passe sont masqués dans les journaux, les erreurs et les exports ; le balayage lit aussi les commentaires.
- Archives, points de reprise et audits : motifs mal formés refusés, historique vide et fermeture corrigés, `security-audit --fix` referme le dossier d'identifiants, un `SKILL.md` posé à la racine est analysé.
- Un formulaire d'approbation MCP n'autorise une action que si sa réponse l'approuve ; une acceptation sans contenu est refusée.
- La reprise d'une session Cowork dans le terminal n'écrase plus les tours ajoutés depuis : une nouvelle copie est créée à côté.
- Les points de reprise laissent de côté les fichiers d'environnement, les journaux et `node_modules` à toute profondeur.
- La liste des archives `tar.xz` et `tar.bz2` ne coupe plus le décompresseur avant la fin.
- `# <instruction>` ne réécrit plus un `.codebuddyrules` qu'il ne sait pas lire, et garde les commentaires.
- La page d'autorisation MCP est ouverte sans passer par un interpréteur de commandes.
- Les extensions isolées enregistrent de nouveau leurs commandes et leurs outils, et se chargent depuis n'importe quel chemin.
- `POST /api/memory/clear` respecte la catégorie avec `olderThanDays` et refuse un âge illisible.
- Les réponses en flux de `/api/chat/completions` demandent la portée `chat:stream`.
- Sur WebSocket, un jeton expiré ou révoqué ne reçoit plus rien et l'agent d'une connexion fermée est libéré. `/desktop` applique les limites de connexions et de taille, refuse `allowedTools` qu'il ne sait pas appliquer, n'annonce plus de dossier de travail et signale `idle` à la fin réelle du tour.
- Questions partagées, durée des notes vocales WebM, clés Web Push et fin du flux des tâches distantes corrigées.
- La relance de fin de session ne retire plus que les entrées de mémoire vides ; l'auto-mémoire garde les lignes qu'elle ne reconnaît pas.
- Les faits relevés par le modèle passent le même contrôle d'écriture que `remember()`.
- Effacer la mémoire enrichie vide aussi sa base ; une décision de revue qui n'a pas pu être écrite est signalée.
- Mémoire : vieux verrou illisible repris, texte des résultats trouvés par le sens, moteur d'images arrêté après un échec, modèle d'embeddings trouvé sans `HOME`.
- Une création d'archive qui échoue laisse l'ancienne intacte ; un motif d'exclusion illisible est nommé.
- Un point de reprise attend la lecture de l'index ; un index sans liste est gardé en copie.
- La branche principale saine est relue avant tout remplacement ; un titre d'export est caviardé et les clés comme `bypass` sont conservées.
- Bac à sable : un profil Seatbelt par lancement, sortie gardée à l'annulation, Docker n'est plus annoncé disponible par cette classe.
- Règles de permission : une interdiction de fichier à la racine couvre toutes les écritures de son chemin ; une autorisation de commande ne couvre plus l'écriture dans un fichier ; une interdiction liée à un dossier vaut dans ses sous-dossiers ; `**` d'une interdiction couvre toute profondeur ; les règles conditionnelles sont évaluées à chaque appel.
- Un dossier système courant n'est plus jugé de confiance pour lui-même.
- Les réglages npm sont bloqués dans les deux casses ; les commandes imbriquées ou sur plusieurs lignes sont relevées.
- La permission de lire des secrets n'ouvre pas leur écriture ; l'arbre d'une archive est lu dans l'espace de travail désigné.
- L'analyse des compétences lit les commentaires et tout le code passé aux interpréteurs.
- Archives : l'archive remplacée n'entre pas dans la nouvelle ; un motif d'exclusion resté ouvert est refusé.
- Export de session : seuls des mots entiers finissant par « pass » échappent au masquage.
- Points de reprise : chaque opération attend la lecture de l'index. Une annulation atteint aussi les commandes hors bac à sable.
- Mémoire : une lecture ou une écriture ratée laisse le fichier et la mémoire en l'état ; titres à plusieurs mots lus, résumé illisible conservé ; verrou d'extraction d'un autre travailleur respecté ; inférences non enregistrées signalées ; faits réconciliés contrôlés comme une écriture directe.

### Confidentialité du shell dans un dépôt Git (chantier 2.3.1)

Le shell, GitTool, `app_server`, les lanceurs de build, de test et de formatage, Docker, Kubernetes et le déploiement refusent les commandes lorsque le workspace suit un chemin d’identifiant classé dans l’index ou HEAD. Le registre refuse aussi les nouveaux outils dans ce cas. Cinq opérations natives de fichiers et leurs alias restent disponibles. Un inventaire illisible ferme les lanceurs. Les autres branches, les copies, les dépôts extérieurs et les processus préexistants restent hors garantie. [Périmètre, plateformes et tests](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/securite/secret-suivi-2-3-1.md).

Les [notes vérifiées du candidat C08 du 4 novembre](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/releases/c08-notes-candidat-2026-11-04.md)
sont conservées séparément avec leur périmètre historique ; la version de cette
branche et les correctifs réunis ci-dessous restent inchangés.

### Sécurité — failles bloquantes de l'audit du 21/10/2026

Chaque correction a un test de reproduction sous `tests/security/audit-2026-10-21/`, rouge sur la candidate `2.4.0-rc.1` et vert ensuite.

- **Confiance par dossier (n° 1)** : ouvrir un dépôt n'exécute plus sa configuration. Les hooks de `.codebuddy/hooks.json` (tous les systèmes de hooks), les serveurs MCP de `.codebuddy/mcp.json` et de `settings.json` `mcpServers`, les règles `permissions.allow`, `trustedPlugins` et `autonomy.json` du projet ne sont chargés que d'un dossier approuvé ; `permissions.deny` s'applique toujours. En terminal interactif, Code Buddy pose la question une fois en listant les commandes déclarées ; la réponse « oui » est enregistrée hors du dépôt (`~/.codebuddy/trusted-projects.json`, par chemin réel, sous-dossiers compris). Hors terminal (`-p`, `buddy server`, flotte), la configuration est ignorée avec un avertissement. Approuver à l'avance : `buddy trust [dossier]` (`--list`, `--revoke`), ou `CODEBUDDY_TRUST_PROJECT=true` pour un processus (CI). Seule la valeur posée par l'opérateur compte : la CLI la mémorise avant de lire le moindre `.env` et retire de `process.env` celle qu'un `.env` aurait posée (quelle que soit sa syntaxe, `=` ou `:`, et quel que soit le `.env` chargé : dossier de lancement, `--directory`, `buddy dev`, `buddy goal`), pour qu'un dépôt ne puisse pas s'approuver lui-même. `/` et HOME ne peuvent pas être approuvés ; `~/.codebuddy` reste la configuration globale, toujours chargée. Effet sur ce dépôt même : son `.codebuddy/mcp.json` (Code Explorer) et son `autonomy.json` ne sont plus chargés tant que le dossier n'est pas approuvé.
- **Outil `export` (n° 5)** : le format pdf appelle `wkhtmltopdf` sans shell (`execFileSync`), le chemin de sortie n'est plus interpolé dans une commande. Le chemin de sortie de tous les formats passe par la porte d'écriture des outils de fichiers : hors du workspace, sur un fichier d'identifiants ou sur un chemin protégé du projet (`.git`, `.codebuddy/hooks.json`…), l'export est refusé.
- **Outil `ocr` (n° 9)** : `extract_region` refuse une région dont les coordonnées ne sont pas des entiers (x, y ≥ 0 ; largeur, hauteur ≥ 1) et appelle `convert` sans shell. L'OCR natif Windows passe le chemin de l'image à PowerShell en argument, plus dans une ligne de commande.
- **`/api/cloud/tasks` (n° 3)** : tout le routeur exige la portée `tools:execute` (ou `admin`), comme `POST /api/tools/:name/execute`. Une clé de portée `read` reçoit 403 sur la création, la liste, le détail, les journaux, l'annulation et la suppression.
- **`contextFiles` des tâches cloud (n° 4)** : chaque fichier doit se trouver dans le workspace du serveur (chemin réel, un lien symbolique ne permet pas d'en sortir) et ne pas être un fichier d'identifiants. Sinon la requête reçoit 400 avec la liste `refused` ; l'exécuteur ignore aussi un tel fichier s'il lui parvient autrement.
- **`environment` des tâches cloud (n° 2)** : n'est plus jamais écrit dans le `process.env` du serveur (il y restait après la tâche : URL du fournisseur détournée pour les tâches suivantes, `JWT_SECRET` remplacé). Les outils d'une tâche cloud tournent dans le processus du serveur, il n'existe donc pas d'environnement propre à la tâche : un `environment` non vide reçoit 400 ; un objet vide reste accepté. Le WebSocket `/ws` lit `JWT_SECRET` une seule fois à son démarrage au lieu de le relire à chaque authentification.
- **Mode plan (n° 16)** : une option longue abrégée est reconnue comme sa forme complète, comme le font GNU `getopt_long` et git. `sort --out=F`, `sort --compress=…`, `hostname --fi=…`, `date --se=…`, `file --comp`, `git log|diff|show --out=…` ne sont plus classés en lecture seule et demandent une approbation. Un préfixe ambigu est traité comme l'option dangereuse.
- **Liens symboliques pendants (n° 14)** : la porte d'écriture suit un lien dont la cible n'existe pas encore (`lstat` + `readlink`) au lieu de le prendre pour un fichier absent du workspace. `create_file`, `write_file`, `apply_patch` et la porte MCP `--allow-write` refusent donc un lien livré par un dépôt qui pointe hors du workspace ou vers `.git/hooks` ; un lien pendant qui reste dans le workspace fonctionne toujours. Une boucle de liens est refusée en écriture.
- **Extraction d'archive (n° 15)** : avant toute écriture, la destination de chaque membre passe par la même porte que `create_file` (workspace par chemin réel, liens symboliques, chemins protégés du projet). Un seul membre refusé et rien n'est extrait : une archive ne peut plus écraser `.git/config` ou `.codebuddy/settings.json`, ni écrire hors du workspace à travers un lien de dossier. Une archive tar ou zip qui contient un lien (symbolique ou matériel) est refusée en entier avant extraction ; le chemin de sortie de `archive create` passe par la même porte d'écriture.
- **`buddy daemon` et `buddy server --no-auth` (n° 6)** : sans authentification, chaque requête du bouclage est un admin anonyme ; une page web ouverte dans le navigateur de l'opérateur pouvait donc exécuter des outils par un formulaire inter-sites, et lire la réponse après rebinding DNS. Le serveur HTTP refuse désormais (403 `BROWSER_REQUEST_REFUSED`) un `Host` qui n'est ni le bouclage ni l'hôte d'écoute, un `Origin` qui n'est ni le serveur lui-même ni une origine CORS autorisée (`null` compris), et, sans `Origin`, un `Sec-Fetch-Site` autre que `same-origin`/`none`. curl, les scripts, le processus principal de Cowork et les pages servies par le serveur ne sont pas concernés. Le serveur authentifié ne change pas.
- **Canal WebChat (n° 7)** : écoute par défaut sur `127.0.0.1` (au lieu de `0.0.0.0`) et refuse de démarrer sur une autre interface sans `authToken` dans son entrée de `channels.json` (`CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK=true` force, comme pour `buddy server`). Le WebSocket et l'API HTTP refusent (403) une page d'un autre site et un `Host` étranger ; la page du canal et les clients locaux sans `Origin` fonctionnent comme avant. `corsOrigins` ne vaut plus `['*']` par défaut mais aucune origine supplémentaire. `allowedUsers` s'applique à l'identité de la trame `auth` (donc seulement avec `authToken`) au lieu de l'UUID tiré au sort par connexion, qui n'admettait personne ; la liste blanche de `channels.json` parvient désormais au canal. Quand `allowedUsers` est posé, la page du canal demande un nom d'utilisateur en plus du jeton, et un message d'un utilisateur hors liste reçoit une explication au lieu d'être ignoré en silence. Ce nom est déclaré par le détenteur du jeton : la liste blanche trie parmi les détenteurs du jeton, la frontière reste le jeton.
- **Groupes Telegram, guildes Discord, salons Slack (n° 8)** : avec l'appairage (actif par défaut) et sans liste blanche statique — le cas d'un simple `TELEGRAM_BOT_TOKEN` —, un message de groupe n'est plus approuvé d'office. Seul un expéditeur déjà appairé (ou sur la liste blanche du canal) atteint l'agent ; les autres sont ignorés sans réponse dans le groupe et sans code d'appairage. Pour utiliser le bot dans un groupe, appairez d'abord chaque personne en message privé, ou posez `allowedUsers` dans l'entrée du canal de `channels.json`.
- **Imports `@` et fichiers d'identité (n° 17)** : un import de `CODEBUDDY.md` (et des règles, d'`AGENTS.md`…) dans le dépôt est toujours lu ; hors du dépôt (`@~/…`, `@//…`, `@../…`, ou un lien symbolique qui sort), seulement si le dossier est approuvé (`buddy trust`) ou si le fichier qui importe est à vous (`~/.codebuddy`, `~/.claude`). Un fichier d'identifiants n'est jamais importé. Même règle pour les fichiers d'instructions eux-mêmes livrés comme liens symboliques : `CODEBUDDY.md`, `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `CONTEXT.md`, `INSTRUCTIONS.md` (et leurs variantes), `.codebuddy/CODEBUDDY.md`, `.codebuddy/rules/*.md`, `.codebuddy/docs/*.md` du contexte JIT, `.codebuddy/SOUL.md`, `USER.md`… Un import refusé laisse la ligne `<!-- import refused (…) -->` et un avertissement.
- **Chargeurs du prompt initial (reprise du n° 17)** : la même garde couvre désormais le chargeur principal des règles, les deux lecteurs de documentation (initialisation et rechargement), `Knowledge.md`, `.codebuddy/knowledge/*.md`, les docs reprises comme connaissances et les sources de l'intro Moltbot. Les fichiers ordinaires du projet et l'intro globale de l'opérateur restent disponibles. `.codebuddy/moltbot-hooks.json` est contrôlé avant lecture ; un JSON invalide est ignoré avec avertissement, sans restauration automatique d'un `.bak` ou temporaire non contrôlé. Le rechargement documentaire retrouve correctement la racine du projet.
- **Identifiants et prompt automatique** : `CODEBUDDY_ALLOW_SECRET_FILE_READ` reste une option des outils de lecture explicite. Elle n'autorise plus un chargeur d'instructions à injecter des identifiants, même dans un dossier approuvé ou lorsqu'un `.env` du dépôt active cette option.

## [2.4.0-rc.1] (2026-10-21) — candidat local, non publié

Candidat de réunion, non publié. TypeScript reste en 5.9 ; le correctif de types TS2430 est inclus séparément.

### Nouveautés réunies

- Auto-amélioration : Harness² B propose et compose des stratégies sous les portes existantes. Memento permet de reprendre une boucle CLI avec un carnet de faits masqués. Le lot D contrôle les compétences créées par l’agent (scripts réellement fournis, chemins confinés, absence de marqueurs de correcteur). **Le lot C reste à réaliser** après la réunion de Memento : cette branche ne le contenait pas.
- Outils : les écarts Hermes réunissent notamment l’analyse CSV et les diagnostics de requêtes JSON.
- MCP : découverte compacte et appel générique disponibles sur activation explicite. Les hooks respectent les décisions JSON ; leur mode strict reste facultatif.
- Cowork : réunion des lots E6 à E9 et missions V1 (navigation, langues, fil de travail, versions et annulation par session), du transport pi ChatGPT Responses et de l’affichage des erreurs fournisseur. La bulle vide observée pendant les essais n’est pas déclarée expliquée.
- Mobile Lisa : visualisation 3D et repli selon les cadences observées. Vision : réactions mieux bornées selon le contexte. Les ateliers D2, hybride et StableGen sont inclus comme outils de préparation ; leurs candidats ne remplacent pas l’avatar distribué.
- Computer use : observations de fenêtre et bancs Cowork/gpu-worker réunis ; leur validation PRÊT porte sur des résultats encore partiels, sans promettre une autonomie générale.

### Fiabilité réunie

- Les instantanés et l’annulation par session utilisent un index Git temporaire neuf, gardent HEAD et l’index utilisateur, et sérialisent les espaces physiques qui se recouvrent. `shadow clean` annonce et conserve un espace modifié ; `shadow clean --archive` libère son emplacement actif en déplaçant ce worktree avec ses données et son index, sans suppression forcée (voir `docs/shadow-workspace.md`). La fermeture d’un agent garde son travail récupérable ; les commandes Git internes neutralisent les programmes de dépôt.
- Les refus d’action restent liés aux arguments et au répertoire approuvés ; les boucles de refus et les répétitions sans progrès sont bornées. Les relances des flux annulent effectivement leur requête et ne recollent pas deux fragments de réponse.
- Les éditeurs conservent les fins de ligne, l’indentation et les diagnostics de correspondance ; les éditions déjà appliquées deviennent sans effet. Dans la sélection compacte, les découvertes explicites du tour remplacent des outils de remplissage dans la cible de huit. Le noyau et les outils de réparation requis restent prioritaires : leur union avec les découvertes peut dépasser huit.
- Recette des défauts : checkpoints, diagnostics de lint, localisation des fautes, restrictions du mode et assets de design inclus dans le paquet.
- En chat interactif `default`, les éditeurs intégrés présentent une seule confirmation avec le vrai diff ; une règle explicite `confirm` conserve sa porte. L’attente d’une confirmation humaine ne consomme plus les 300 secondes du budget d’exécution de cette tâche et ne suspend pas les délais des autres conversations.
- Les options ponctuelles `--api-key` et `--base-url` ne modifient plus la configuration durable : `--save-settings` permet de les enregistrer explicitement. L’aide courte montre les options headless courantes ; `--help-all` reste la référence complète des commandes et options.

### Hygiène du candidat

- Les documents et scripts de QA réunis utilisent des chemins configurables et des noms d’hôtes génériques. Les juges visuels demandent un serveur d’inférence explicite ; aucun gros modèle local n’est choisi par défaut. Les preuves et l’inventaire opérationnel détaillé restent hors du paquet public.
- Le verrou de dépendances `undici` est réconcilié pour permettre une installation propre avec `npm ci`, sans dépendre des modules installés dans un autre worktree.
- Reprise après relecture : chaque confirmation d’outil conserve sa clé liée aux arguments et au répertoire. En mode `default`, les drapeaux larges de session posés par le headless ou les boucles ne valent pas approbation pour un outil dont les métadonnées demandent confirmation ; sans canal d’approbation, l’appel est refusé.
- Arbitrage entre les lots fiabilité et MCP compact : une règle explicite `confirm` reste obligatoire. Pour une confirmation issue des seules métadonnées (`source: default`), `dontAsk`, `bypassPermissions` et l’opt-in `CODEBUDDY_AUTO_CONFIRM=true` conservent leur autorité explicite, comme dans la référence ; ils ne désactivent pas les refus de mode, les règles `deny`, le confinement ni les chemins protégés. Cet arbitrage doit être relu dans l’audit de sécurité en cours. `acceptEdits` autorise les éditions réversibles connues ; son refus injustifié provenait déjà du lot fiabilité avant la réunion.

### Avant une sortie

- Terminer l’audit de sécurité en cours et traiter ses conclusions ; ce candidat ne vaut pas avis de sécurité.
- Décisions sur le nom du produit, l’adoption de TypeScript 7, puis la fusion et la release.
- Achever le lot C Harness² et les validations de plateforme et d’interface non rejouées ; consulter le rapport du candidat pour les échecs préexistants et nouveaux mesurés.

### Correctifs déjà présents dans la référence

### Ajouté

- `buddy grill` et `/grill` : entretien FR/EN par rondes et prérequis, recommandations acceptées par « oui », exceptions par question, recherche des faits en lecture seule et création de `PLAN.md` après accord explicite. Réponses headless par fichier JSON (`--answers` ou `-p "/grill …" --grill-answers`). Protocole adapté de Matt Pocock, attribution MIT conservée ; aucune implémentation automatique.

### Corrigé

- Le paquet et les guides déclarent Node.js 22 comme version minimale, conformément au contrôle de démarrage.

- Première heure : les correctifs du 16/10 (garde Node au démarrage (initialement ≥ 20, désormais ≥ 22), premier lancement qui détecte un Ollama actif, modèles locaux classés par capacité, indicateur d'attente sur une seule ligne) et la préservation des données du 18/10 sont intégrés. Ollama natif : deux appels d'outils parallèles reçus dans des morceaux séparés du flux ne se recollent plus en `create_filecreate_file`.
- Grill : masquage des secrets avant le modèle et dans les sorties, sources consultées dédupliquées sans copie brute dans le plan ; saisie interactive conservée après erreur avec `retry`, ponctuation et réponses usuelles acceptées, correction des décisions avant accord, nom de plan alternatif en cas de collision et JSON d’erreur préservant le plan. Les faits relus tiennent dans un extrait borné par la fenêtre ; au plafond de session, `retry` ne promet plus une reprise. L’idée, les réponses et le texte du modèle ne sont plus masqués sur les mots ordinaires (« token: JWT »).

- Première heure : les correctifs du 16/10 (garde Node ≥ 20 au démarrage, premier lancement qui détecte un Ollama actif, modèles locaux classés par capacité, indicateur d'attente sur une seule ligne) et la préservation des données du 18/10 sont intégrés. Ollama natif : deux appels d'outils parallèles reçus dans des morceaux séparés du flux ne se recollent plus en `create_filecreate_file`.
- Cowork sous Linux : la recette publiée `npx vite build` s'arrêtait en `JavaScript heap out of memory` sous la limite de tas par défaut de Node ; `npm run build:vite` (dans `cowork/`, repris par `build:e2e` et `launch-cowork.sh`) relève cette limite à 8 Gio, prévoir environ 6 Go de mémoire libre. `launch-cowork.sh` ne sort plus en silence (code 2) quand le cache Playwright est absent.
- Terminal : un message d'erreur qui porte déjà son icône ne la répète plus, et les journaux affichés sur un terminal ne portent plus d'horodatage UTC (`LOG_TIMESTAMPS=true` le rétablit ; fichiers et tubes le gardent).
- `buddy doctor` sonde l'Ollama enregistré par `buddy onboard` quand `OLLAMA_HOST` est absent, et ne marque plus d'un ⚠️ les outils facultatifs absents, que son résumé ne compte pas.
- `buddy session list` affiche des identifiants complets (« session_ » s'affichait pour toutes les sessions) ; `session resume` et `session last` donnent la commande qui continue la conversation.
- La surveillance des compétences n'affiche plus d'avertissement EMFILE au-dessus du chat : la relecture à la demande prend le relais sans action de l'utilisateur.
- Le validateur bash ne prend plus `{ ...process.env }` écrit par un heredoc pour la lecture d'un fichier `.env`.
- Chat : le pied affiche `Local` pour un Ollama ou LM Studio d'une autre machine du réseau, et `Edits: automatic` quand le chat est lancé en `--permission-mode acceptEdits` ; la ligne `Token usage` ne s'imprime plus au-dessus de l'interface.
- `/help` tient sur un écran (commandes essentielles et une ligne par catégorie) ; la liste détaillée est sous `/help all`.
- Saisie : une commande et Entrée arrivées dans le même morceau (rendu lent) sont soumises au lieu de devenir un saut de ligne ; plusieurs Ctrl+C arrivés ensemble ferment le chat.
- `buddy -p` sort en code 1 quand le garde-boucle arrête le tour (il sortait en 0).

- Telegram, Discord et Slack : quand `allowedUsers` est configuré, un message de groupe d'une personne hors liste est ignoré sans réponse. Auparavant, l'appairage actif par défaut laissait passer tout message de groupe : il suffisait d'ajouter le bot à un groupe pour contourner la liste.
- WebSocket : une socket authentifiée par JWT cesse d'être honorée à l'expiration du jeton (comme les jetons d'appareil) ; les messages encore en file d'une socket fermée ne s'exécutent plus.
- Une conversation (socket, discussion de canal) ne lance plus son tour suivant pendant qu'un tour dépassé par le délai de file tourne encore ; une tâche non idempotente n'est plus rejouée.
- `/clear` ouvre une nouvelle session au tour suivant au lieu d'écraser la conversation enregistrée ; `/undo` annule enfin les éditions faites par les outils, un cran à la fois.
- Mémoire persistante : une valeur contenant un retour chariot se relit à l'identique (elle disparaissait, et pouvait rendre le magasin illisible) ; une clé contenant `*` ou un saut de ligne est refusée ; une mise à jour sans options garde catégorie et étiquettes (une entrée `pinned` ne devient plus oubliable) ; une entrée oubliée par un autre processus ne ressuscite plus ; deux restaurations d'archive simultanées ne suppriment plus une autre entrée ; la recherche de mémoires pertinentes ne renvoie plus que les correspondances.
- Discord : une réponse de plus de 2 000 caractères est envoyée en plusieurs messages au lieu d'échouer, et `@everyone` n'est jamais notifié.
- Gemini natif : deux appels d'outils parallèles d'une même réponse en flux ne fusionnent plus en un seul appel.
- Retour arrière des checkpoints : les fichiers binaires et les droits d'exécution sont restaurés tels quels ; un identifiant de session ne peut plus écrire hors du dossier des sessions ; la reprise après crash ne propose plus la session d'un autre projet ; une session enregistrée abîmée (appel d'outil `null`) ne fait plus planter sa reprise.
- `buddy server --no-auth` (et `buddy proxy --no-auth`) refuse de démarrer sur une adresse autre que le bouclage (`0.0.0.0`, réseau local, tailnet) : un appelant anonyme y avait la portée `admin` sur `/api/a2a`. Code `SERVER_UNAUTHENTICATED_NETWORK_BIND`, aucun port ouvert. Pour garder volontairement ce mode, définir `CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK=true` dans l'environnement du service ; le serveur démarre alors avec un avertissement.
- La télémétrie (Sentry, OpenTelemetry) est désactivée par défaut. `/telemetry on` reste l'opt-in. `DO_NOT_TRACK=1` coupe la collecte même si le réglage enregistré est actif. Aucun identifiant d'installation n'est créé par ce réglage.
- Les hooks commande (sortie 0) et HTTP réussis respectent les refus JSON `decision: "block"` et `permissionDecision: "deny"`, y compris sous `hookSpecificOutput` ; `ask` bloque avec une demande explicite d'approbation.
- Les sorties de hooks à racine JSON non objet (`null` de `jq -r .absent`, booléen, nombre, chaîne, tableau) laissent poursuivre avec avertissement par défaut ; les valeurs de décision inconnues dans un objet restent refusées.
- Le décodage stdout/stderr des hooks préserve les caractères UTF-8 reçus en plusieurs morceaux, pour éviter les raisons corrompues et les faux refus stricts.
- Les estimations de coût lisent une table tarifaire commune avec source et date par modèle ; les alias de modèles utilisent le prix de leur cible.
- Dans Cowork, un nouveau budget YOLO vaut 100 $ par défaut au lieu de 10 $, avec 400 tours au lieu de 50 ; un budget déjà enregistré est conservé. Le plafond est configurable jusqu'à 1 000 $ et transmis au moteur intégré.

### Ajouté

- Mode strict des hooks, opt-in via `CODEBUDDY_HOOKS_STRICT=true` ou `"failClosed": true` par handler : refus explicite sur délai dépassé, échec commande/HTTP, sortie JSON illisible ou entourée de texte et racine non objet. En strict seulement, le délai HTTP couvre aussi la lecture du corps ; par défaut, il s’arrête aux en-têtes et la décision du corps reste appliquée même après le délai. En strict, le JSON précédé de texte est refusé aussi sans clé de décision (`updatedInput`, `additionalContext`) ; après échec d’analyse, un objet est reconnu par `{` en début de sortie ou `{` suivi d’une clé entre guillemets. Le texte ordinaire contenant `[INFO]`, des accolades sans clé JSON, des horodatages ou des listes textuelles reste accepté.

## [2.3.0] (2026-10-01) — non publiée

- **Claude CLI — reprise de revue du 13/10/2026** : l'environnement enfant utilise une liste blanche (les secrets des autres fournisseurs/services ne passent plus, même via `extraEnv`) ; le registre actif et ses consommateurs excluent `claude-cli` sans sélection explicite, tout en conservant les chaînes de repli explicitement déclarées. Le guide distingue les hooks utilisateur/projet désactivés des greffons intégrés et de leur activité de démarrage résiduelle.

- **Fournisseur Claude Code CLI (13/10/2026)** : `CODEBUDDY_PROVIDER=claude-cli` utilise le binaire officiel `claude -p` avec son abonnement, sans clé API Code Buddy. Conversation JSON/stream-JSON, aucun outil natif/MCP/Code Buddy, prompt sur stdin fermé ; modèle configurable sans version imposée, délai et annulation bornés, classification des erreurs pour le repli. [Guide et source officielle](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/claude-cli-provider.md), politique Anthropic mise à jour le 07/10 et vérifiée le 13/10. Essai Linux sous HOME isolé : refus propre de connexion ; compte abonné et autres OS non validés.

- **Dépendances (audit 10/10/2026) — paquet installé sans avis haut** : `@browserbasehq/stagehand` et `pptxgenjs` deviennent des dépendances pairs optionnelles, comme `node-llama-cpp` : `npm install -g @phuetz/code-buddy` ne les installe plus. Le tarball installé dans un dossier vierge passe de 5 paquets hauts (6 avis GHSA) à **0 haut, 0 critique** selon `npm audit`. Pour l'opérateur de navigateur (`browser_operator`, smoke Browserbase) : `npm install -g "@browserbasehq/stagehand@^3.6.0"` (Node ^20.19 ou ≥ 22.12) ; pour la sortie PPTX de `generate_document` : `npm install -g "pptxgenjs@^4.0.1"` (sans `-g` pour une installation locale ; `--prefix ~/.codebuddy/npm-global` si l'installeur a utilisé son préfixe utilisateur). Sans eux, l'outil répond par cette commande ; un module manquant à l'intérieur d'un paquet installé reste une vraie erreur. Les installer réintroduit leurs avis : Stagehand 3 tire `undici` 5 et `@fastify/busboy` 2 par le SDK `ai` 5 ; PptxGenJS 4.0.1, dernière version publiée, déclare `image-size` 1.x sans jamais le charger. Stagehand 4.2 retire la chaîne mais exige Node ≥ 22.18 et change toute son API : migration à faire à part. L'application Cowork (`COWORK_REQUIRED_PEER_DEPENDENCIES` dans `prepare-core-runtime`) et l'image Docker (réinstallation après `npm prune --production`) continuent d'embarquer les deux paquets, avec les overrides du dépôt. Documentation : [docs/install.md](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/install.md#optional-features-installed-on-demand).
- **Dépendances (audit 09/10/2026)** : `glob` 13 remplace `fast-glob`, en conservant les limites de motifs, les exclusions et les entrées de fichiers utilisées par le CLI. Le repli SQL optionnel utilise désormais SQLite WebAssembly (`sql.js` 1.14) plutôt qu’AlaSQL : sans `better-sqlite3`, les requêtes suivent le dialecte SQLite, pas les extensions JavaScript d’AlaSQL. Cela retire les chaînes runtime `braces` et React Native/Jest/Metro ; 15 exceptions d’audit sont supprimées. Les 12 exceptions de développement/publication restantes ont des revues individuelles les 16, 20 et 23/10.
- **Correction (09/11/2026) de l’entrée précédente** : depuis la fusion du 25/10/2026, le repli sans `better-sqlite3` est le moteur SELECT minimal (`engine: 'basic'`) ; `SQLAgent` ne charge plus `sql.js`. Les requêtes avec `GROUP BY`, agrégats ou jointures exigent donc `better-sqlite3`.
- **Skills, injections `!\`cmd\`` (F3)** : elles exigent un fichier source livré avec le paquet ou situé sous un dossier explicitement approuvé via `trust-folders.ts` (`~/.codebuddy/trusted-folders.json`, `folders`). Le cwd, le niveau « bundled » déclaré, le dossier des skills utilisateur et la désactivation du contrôle général ne valent pas approbation. Sinon, remplacement par `<!-- bash blocked -->` et un seul avertissement par source. Pour les injections autorisées, Bubblewrap est utilisé automatiquement lorsqu'il est utilisable, avec un espace PID séparé et un `/proc` privé : les processus de l'hôte, dont Code Buddy, sont invisibles. Si `CODEBUDDY_NATIVE_SANDBOX` exige un confinement et que Bubblewrap n'est pas utilisable, refus sans repli en clair ; Landlock n'est pas substitué, car sa politique shell autorise les lectures du `/proc` de l'hôte. Sans Bubblewrap utilisable et sans confinement demandé, seuls les skills de confiance peuvent exécuter en clair : cette approbation est la barrière contre l'auteur hostile. Le filtrage de l'environnement reste une **hygiène, pas une barrière** contre la lecture des secrets du parent. Un échec de lancement confiné ne provoque aucun nouvel essai non confiné. Les points de montage sous `/tmp` sont créés avant de sceller ce répertoire.
- **Sécurité (audit 09/10/2026)** : les hooks de projet exigent une approbation explicite du dossier dans `~/.codebuddy/trusted-folders.json` (`folders`) ; le dossier courant et la désactivation générale du contrôle de confiance ne valent pas approbation de hooks. Les hooks utilisateur restent exécutables ; leurs sous-processus, leurs substitutions d’en-têtes HTTP et les injections Bash de skills reçoivent un environnement filtré par `ShellEnvPolicy`. `TOOL_INPUT` est transmis uniquement via l'environnement et stdin, jamais interpolé dans le code du shell (POSIX : `"$TOOL_INPUT"` ; cmd : lecture par script ou stdin). Les sorties des hooks en erreur ne sont plus copiées dans les avertissements. Les proxys avec identifiants sans schéma sont filtrés.
- **Sécurité headless** : `buddy -p` ne peut plus approuver une création de fichier hors projet par le drapeau `allOperations`. Les répertoires temporaires partagés (`/tmp`, `/var/tmp`, répertoire temporaire système) sont en lecture seule pour les outils de fichiers hors projet ; une création reste autorisée dans le projet, y compris lorsqu'il est lui-même temporaire. Les chemins ajoutés explicitement à l'espace de travail gardent leur politique d'approbation.
- **Reprise mobile** : les routes de reprise exigent la portée JWT `sessions` (ou `admin`). Une session sans propriétaire exige `CODEBUDDY_OWNER_USER_ID` égal au sujet ; l'absence de configuration ferme l'accès.

## [2.3.0] (2026-10-08) — non publiée

### Sécurité

- **security:** Les lecteurs directs intégrés refusent les fichiers d’identifiants classés, y compris les lecteurs documentaires et multimédias ; les archives sont contrôlées avant lecture et extraction. `buddy server` et le serveur sans JWT de `buddy daemon` écoutent `127.0.0.1` par défaut. Le serveur limite le débit sans faire confiance aux en-têtes de proxy non configurés et refuse les JWT mal formés ; l’environnement Bash transmis aux commandes retire `*_PAT`, `*_HEADERS` et les proxys avec mot de passe. **Limite connue : le filtre statique du shell ne couvre pas toutes les lectures récursives ni les chemins construits à l’exécution. Un secret suivi par Git peut encore être extrait par une commande shell qui lit les objets Git. Le contrôle ajouté après cette version est décrit dans la section 2.4.0.**
- `buddy security audit` vérifie les réglages de sécurité du profil, des skills et de MCP ; son option `--fix` resserre les permissions des fichiers après sauvegarde des modes. Les audits incomplets ou portant sur des fichiers spéciaux échouent explicitement (`36fac9ed1`, `16aa191df`, `aed8b35c9`).
- Un serveur MCP ne peut plus lancer librement un shell ni écrire hors des emplacements autorisés ; ses outils d'écriture doivent être explicitement listés (`0d9c5b2c9`, `48adb3f31`, `1d713a409`, `c7e4066ca`).
- L'App Studio limite l'environnement transmis aux commandes et masque les clés dans la console, le chat et l'historique des versions (`a508f43d4`, `ec47c2103`, `5390cb1d2`).
- **Bac à sable natif** (`CODEBUDDY_NATIVE_SANDBOX`, activé à la demande) : `bash` ne laisse plus joignables les sockets des moteurs de conteneurs (docker, containerd, podman, cri-o), équivalents root sur l'hôte. Sous Bubblewrap ils sont masqués ; sous Landlock, qui ne contrôle pas `connect()` sur un socket Unix, la commande est refusée quand un de ces sockets est joignable ; sous `sandbox-exec`, une règle interdit la connexion sortante vers eux. `/run/user` (bus de session, agents ssh et gpg), le bus système et `SSH_AUTH_SOCK` sont aussi masqués, et un fichier secret du dossier personnel (`.npmrc`) ne fait plus échouer tout le confinement. Limite : sans la variable, `bash` s'exécute comme avant, sans confinement (`777c32bf2`, `db148dd89`, `13cb35ca8`).
- **Skills importés** : leurs scripts sont importés sans bit exécutable avec leur empreinte sha256, et les lancer par `bash` demande une confirmation explicite, refusée sans humain, avec l'empreinte recalculée juste avant le lancement. Binaires, archives, liens et scripts dangereux restent en quarantaine. La garde s'appuie sur l'analyseur shell réel (here-documents, here-strings, tubes, `source`, `coproc`, enveloppes à options, variables littérales, mots de commande non littéraux refusés) et couvre tous les outils d'exécution (`caa9dba39`, `fdf70e626`, `f4d7a8548`, `7f8d6f0e7`, `28d44dbb6`). Limite documentée : la frontière se limite au lancement direct d'un script du skill (`58e0dfc6e`).
- **Dépendances** : la porte d'audit de la CI (`scripts/ci-audit-gate.mjs`) passe avec 0 avis critique et 27 avis hauts documentés dans `audit-allowlist.json`, chacun avec motif et échéance. Cette porte audite l'arbre du dépôt, où les `overrides` s'appliquent ; ils ne s'appliquent pas à une installation de `@phuetz/code-buddy`. Le paquet installé a donc été corrigé à la source : les embeddings locaux passent de `@xenova/transformers` à `@huggingface/transformers` (`protobufjs` 6.11.6 disparaît), et `node-llama-cpp`, dont aucune version publiée ne quitte `simple-git` 3.x (avis critique, `@simple-git/argv-parser` compris), devient une dépendance de pair optionnelle à installer à la demande (`npm install node-llama-cpp`) ; le shim `vendor/simple-git-compat` est supprimé. Mesuré sur un tarball installé en HOME vierge : ces trois paquets sont absents et `npm audit --omit=dev` ne compte aucun avis critique (il reste des avis hauts, dont `image-size` et `undici`, hérités de dépendances transitives). `handlebars` 4.7.10 (outil de release, hors paquet) répond à un avis critique publié depuis. Corrigés : `simple-git`, `proxy-addr`, `source-map-js` (`d5ed367c7`), le SDK MCP en 1.32.1 (GHSA-6qxp-vccf-f47h) et `shell-quote` en 1.12.0 (GHSA-pqg4-j6r4-53mv), cause de l'échec de la CI de `main` le 07/10 (`660ea68c7`).
- **Confidentialité des appels auxiliaires** : les extractions de leçons et de mémoire, la consolidation, la classification et le résumé suivent le fournisseur de la session au lieu du login ChatGPT ; un rôle explicite `CODEBUDDY_AUXILIARY_<ROLE>_PROVIDER` reste possible et `CODEBUDDY_LOCAL_ONLY` refuse une cible distante (`064ff3a9c`, voir `docs/fournisseur-auxiliaire.md`).
- Le paquet npm est refusé par un test s'il contient une carte des sources, un secret ou un chemin personnel (`ea17705a8`, `f946445c3`).

### Correctifs

- **Édition de fichiers** : `str_replace` et `multi_edit` échouent avec « N occurrences » au lieu de modifier la première en silence quand `old_str` apparaît plusieurs fois sans `replace_all` (stratégie exacte puis approchée) ; `old_str` vide, fichiers binaires, Unicode décalé et fins de ligne mélangées sont refusés ; le remplacement se fait à l'endroit trouvé. `apply_patch` est tout ou rien, conserve CRLF et BOM, et `Add File` n'écrase plus un fichier existant. Un banc de 35 cas de corruptions silencieuses échouait sur `main` (`847d8dc1a`, `88875ea54`, `6107c1bf4`, `c81eeb54b`, `52d3e1f56`, `ddd924287`).
- **LM Resizer** : la sortie d'un outil est compressée avant d'être tronquée à ~100 Ko (une ligne d'erreur au milieu de 1,3 Mo n'est plus perdue), l'appel suit l'interface du sidecar 0.2.4 (CLI et HTTP), un échec reste visible partout et le magasin de récupération est privé (`0f4a856f8`, `f68101e9a`, `4a9389a1f`, `733674fbe`, `ac3b04b11`, `c3dd1c9c1`, `8db32a125`).
- **Graphe de connaissances** : `buddy research` se termine avec le moteur Rust du graphe (le sidecar ne retient plus la sortie du processus) (`9d0a8bcd2`).
- **Coût** : un appel payant n'est plus affiché « 0 $ forfait » ; seuls ChatGPT OAuth, Gemini CLI et Antigravity CLI sont des forfaits, le montant renvoyé par OpenRouter (`usage.cost`) prime sur la table, et le plafond de session n'est plus annulé par une URL de bouclage (`d145999dd`, `9f3e5afaf`, `168ecbb2c`).
- **Boucle d'agent** : une boucle qui explore sans écrire reçoit un seul message de recentrage (30 appels sans écriture avec relecture, ou 60), le refus d'écriture hors espace de travail dit quoi faire, et la progression `-p` compte des tours et non des appels d'outils (plus de « 150 % (225/150) ») (`a1cfe1cb8`, `9398f5ff9`, `470569cd6`).
- `buddy -p -m <modèle>` ne fait plus avaler `-m` par `-p` : sans cela, le modèle n'était pas posé et toute la session partait vers le fournisseur détecté (ChatGPT OAuth s'il est connecté), tout en annonçant le modèle demandé (`064ff3a9c`).
- Les estimations de coût lisent une table tarifaire commune avec source et date par modèle ; les alias de modèles utilisent le prix de leur cible. Dans Cowork, un nouveau budget YOLO vaut 100 $ par défaut au lieu de 10 $, avec 400 tours au lieu de 50 ; un budget déjà enregistré est conservé, et le plafond est configurable jusqu'à 1 000 $.

### Performance — cache

- La date, le dossier de travail et la ligne `Project:` restent envoyés à chaque requête mais après le préfixe stable, et le contexte variable (date, dossier, mémoire, leçons, tâches) est ajouté à la fin, en ajout seul : le préfixe déjà envoyé ne change plus d'un tour à l'autre (`b544dc05e`, `62336a7f3`, `b506e637f`). Les jetons servis par le cache sont comptés dans le flux de réponse (`c111cb72b`).
- Les résultats d'outils anciens ne sont plus réécrits à chaque tour : leurs stubs ne portent plus d'âge (`[Tool result expired]`), chaque étape est idempotente, et l'expiration se fait par paliers (`CODEBUDDY_TOOL_TTL_STEP`, défaut 10 tours, 1 = à chaque tour). Avant, le plus ancien résultat changeait à chaque requête et le cache restait bloqué au préfixe qui le précède (≈ 12 000 jetons) ; contrepartie : un résultat est réduit au plus 9 tours plus tard (`8f10ad2df`).
- Mesure sur cette version : 50 requêtes d'un audit en lecture seule de 36 fichiers (OpenRouter, `deepseek/deepseek-v4.1-flash` servi par DeepInfra), 89,5 % des jetons d'entrée lus en cache (92,5 % de la 21e à la 40e requête), 0,03 $ au total, contre 30 à 45 % avant le correctif. Les ruptures de préfixe tombent aux paliers d'expiration (messages 7 et 25) et une fois sur le message système ; un seul modèle et un seul fournisseur ont été mesurés.

### Compatibilité Claude 5.5

- Le modèle par défaut du fournisseur `anthropic` est `claude-sonnet-5-5` (remplaçable par `ANTHROPIC_MODEL` ou `CLAUDE_MODEL`) au lieu d'un modèle retiré qui répondait 404 ; les catalogues de repli, ceux de Cowork et de l'extension VS Code suivent la gamme 5.5 (`9d0416aaf`, `935ecc37c`, `6e1a697f7`).
- `temperature`, `top_p` et `top_k` ne sont plus envoyés aux modèles qui les refusent (400 « deprecated ») (`cd0afc224`).
- Un appel d'outil ne casse plus au deuxième tour : le type de l'appel était concaténé à chaque fragment de flux (`6c30fde0b`).
- Une réponse vide (réflexion adaptative qui consomme `max_tokens`) est une erreur explicite qui nomme le budget au lieu d'un succès vide ; la réflexion étendue reste en `enabled`, seule forme acceptée par l'endpoint compatible OpenAI. `CODEBUDDY_ANTHROPIC_THINKING=disabled` coupe la réflexion quand le modèle le permet (`cd0afc224`).
- Limite : les tarifs Claude 5.5 ne sont pas dans la table des prix (repli « modèle inconnu ») ; ils sont reportés en 2.3.1. Les essais réels contre l'API Anthropic ont été faits par l'auteur du correctif sur Haiku 5.5 et Sonnet 5.5 ; ils sont à rejouer à la relecture.

### Premier contact et commandes

- L'aide du terminal et les erreurs d'entrée donnent des indications plus utiles ; les guides d'installation et de démarrage concordent avec les commandes réellement disponibles (`959dd8e75`, `aa434d58a`).
- Le premier démarrage avec Ollama recommande un modèle capable d'appeler des outils (`175dd0b84`).
- `buddy fleet token` accorde les droits nécessaires pour écouter la flotte et appeler un outil distant dans son usage par défaut (`c727be659`).
- `buddy config set`, `patch` et `unset` permettent de modifier la configuration sans ouvrir une session interactive (`80f34be1c`).

### Travail quotidien

- L'historique récent rassemble les sessions du terminal, de Cowork et du mobile ; les sessions de messagerie peuvent être remises à zéro avec archivage (`8268c410c`, `256f4a7ef`, `ed6532b02`).
- L'App Studio peut corriger une génération, conserver des versions par projet, cibler un élément de l'aperçu, montrer les journaux du serveur de développement et exporter le site construit (`4275a2c7e`, `88ea45717`, `9bcbeb11a`).
- `buddy research ingest` accepte des flux RSS/Atom, des dépôts GitHub et des modèles Hugging Face comme sources de recherche (`1cad66387`, `e53a94b15`).
- `buddy deploy run` prépare le déploiement d'un site vers Cloudflare Pages ou Netlify en simulation par défaut ; `buddy provision db-auth` prépare une base Postgres et des vues d'authentification avec application explicite (`5efa2012b`, `b4dca6c68`).
- `buddy figma import` convertit une maquette Figma en composants React ; un gabarit Expo est disponible dans l'atelier d'applications (`df56fa031`, `5f5f92969`).

### Fiabilité et visibilité

- Le navigateur reconnaît mieux certaines consignes d'action en français, vérifiées dans Chromium réel (`e01e83cc3`).
- Le renouvellement de connexion ChatGPT indique la cause effective de l'échec ; la vidéo expose la réponse du service et évite un blocage de téléchargement (`feb9e2072`, `2069d6007`).
- L'interface affiche l'état réel d'une exécution et les outils de projet signalent leurs échecs au lieu de laisser croire qu'ils ont réussi (`eb7c32aaf`, `ab11749d8`).
- La PWA mobile cesse les reconnexions après un refus d'authentification ; la déconnexion Telegram attend la fin du traitement en cours (`74a96cd82`, `d848352fb`).
- Le suivi des skills continue à fonctionner quand la limite des observateurs noyau est atteinte (`31f02fd9e`).

### Documentation

- Le catalogue décrit 91 fonctionnalités avec un état et des preuves graduées ; les documents de prise en main et l'explication française ont été précisés (`6ee17ced4`, `de496d5c3`, `aa434d58a`, `5e42b991d`).

## [2.2.0] (2026-09-17)

### Added

- **mcp** (`36d73e6`): OAuth for hosted ElevenLabs over `streamable_http`: loopback PKCE sign-in, cancellation releases the local port, bounded retry of token exchange and `tools/list`, invalid tokens are dropped without losing the configured client. OAuth is refused on transports that do not support it. The ElevenLabs template stays disabled until configured.
- **mcp:** `buddy mcp add-json -y/--yes` adds a server without the interactive confirmation; without a TTY and without `--yes` the command exits with an explicit error instead of waiting.
- **status:** the effective theme is shown in `/status` and exposed as `theme` in `buddy doctor --json`.
- **fleet:** add `peer_tool_invoke` agent tool wrapping `peer.tool.invoke` so a local agent can read/search on a connected peer (`view_file`, `list_directory`, `search`). Outbound only (`fleetSafe: false`); the three remote gates (allowlist, fleetSafe, workspace root) stay on the peer. Paths are forwarded, not resolved on the caller. Unrecognized peer errors are redacted (no absolute paths or secrets). The tool is force-included only when fleet peers are connected or the query is a fleet inspection.

### Fixed

- **cli:** interrupting a headless run (`-p`, loop, try) with SIGINT now exits with 130 and keeps stdout clean (shutdown progress goes to stderr, no terminal escape sequences outside a TTY), so scripts can tell an interruption from success and JSON output stays parseable. Interactive sessions and supervised servers keep exit 0.
- **mcp:** `buddy mcp add` and `add-json` close their connection probe after a successful add; the command no longer hangs on a live stdio child.
- **fleet:** Lemonade id `Qwen3.6-35B-A3B-MTP-GGUF` now hits a dedicated case-insensitive GGUF row (`supportsToolCalls`, lite agent surface) instead of the hosted 262k `qwen3.6*` profile. OpenAI-compat also treats `qwen3*` as tool-capable so `tools`/`tool_choice` are not stripped on local ports. Recommended default: Qwen3.6 via Lemonade, fallback `gemma4:12b`.

## [2.1.0] (2026-09-16)

### Added

- Explicit resource catalog with freshness-aware selection, and authorized RagChat search with page citations.
- MCP configuration import for documented Hermes/OpenClaw subsets, SDK SSE/Streamable HTTP, native-name filtering and secret references.
- Optional authenticated A2A JSON-RPC text bridge and `a2a_call`, with bounded contexts and read-only peer tools.

### Fixed

- Sandboxed programmatic tool execution waits for the child process to close before returning; a bounded closure failure is reported explicitly instead of claiming success while a workspace may remain locked.
- Pre-execution context compaction preserves pending tool calls so their real results reach the model instead of being replaced by synthetic lost-result messages.

- Persona hot reload failures no longer terminate Windows Node 20 processes when a watched directory disappears; already-loaded personas remain available.

- Session-scoped facts memory across interactive, headless and Cowork agent turns; complete MCP tool schemas with or without RAG selection.
- Slash discovery and runtime settings, conversation export/resume, and Cowork Fleet, workflow and skill execution issues.
- Non-mutating offline doctor diagnostics, explicit project configuration resolution and repeated-task detection that accounts for volatile task IDs.

See [release notes 2.1.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.1.0.md) for setup and known integration limits. Earlier entries below retain their historical dates and validation scope.

### Added

- Opt-in Fleet rooms on the existing `/ws` endpoint: member signatures, private room membership, threads, mentions, durable history and cursor replay. Manage them with `buddy fleet rooms`.
- The `fleet_room` agent tool reads or publishes to a configured room through the existing tool policy. An optional outbound bridge shares bounded system and sensory status observations with a mission identifier.

### Fixed

- `ae883f5`: `buddy login` prints the complete sign-in URL and keeps waiting for a manual browser callback if automatic browser launch fails.
- ChatGPT login and token refresh no longer report success when credentials cannot be saved; login explains how to resolve the storage failure.
- Cancelled or timed-out ChatGPT logins ignore late token responses instead of replacing saved credentials after the login has ended.

## [2.0.0](https://github.com/phuetz/code-buddy/compare/v1.8.0...v2.0.0) (2026-08-26)

### Surveillance événementielle, sécurité flotte, remédiation bornée et installation (5 septembre 2026)

Surveillance cadencée par les battements du système nerveux, durcissement défensif du moteur de sécurité, remédiation automatique bornée des processus emballés et validation d'installation depuis GitHub :

- **Surveillance événementielle (vitals, schedule, domain bridge, rule templates, opérateurs de seuil)** :
  La surveillance des ressources et du temps abandonne les boucles occupées pour un échantillonnage pur cadencé par les battements du scheduler (`HeartbeatScheduler`, `src/sensory/system-vitals-emitter.ts`, commit `4a68e4829`). L'émetteur lit mémoire, GPU, flotte, disque et `/proc`, émettant les percepts `modality:'system'` (`resource_threshold`, `disk_low`, `fleet_saturated`, `process_runaway`). La détection de processus emballé mesure le CPU instantané via le delta de jiffies de `/proc/<pid>/stat` (`(Δjiffies/clk_tck)/Δt·100`) entre deux passes, écartant la moyenne de vie `ps pcpu` (`c90406439`) ; elle intègre une garde anti réutilisation de PID (`startTime` au champ 22 de `/proc/<pid>/stat`) et conserve les compteurs sur lecture nulle transitoire (`c90406439`). La portée de scan est paramétrable (`server` pour les descendants du serveur, `user` pour l'ensemble des processus de l'utilisateur afin de couvrir les sessions CLI externes et les orphelins reparentés à PID 1, `242e1460b`) avec une liste d'exclusion par `comm` exact (`242e1460b`, `c90406439`). Le déclencheur horaire autonome (`src/sensory/schedule-emitter.ts`, `3460c9af8`) émet `time/tick` (`hhmm`, `weekday`, `iso` UTC ISO-8601, `minuteOfDay`) à cadence sub-minute (`d58fc575a`). Les filtres du moteur de règles (`src/sensory/sensory-rules-engine.ts`, `f4417863e`) supportent les opérateurs de seuil numériques `{op:'gt'|'gte'|'lt'|'lte'|'eq'|'ne', value:number}` où une valeur absente/null ne se coerce plus en 0 (`25bd08c76`), préservant l'égalité stricte des chaînes. Le pont de domaine (`src/sensory/domain-event-bridge.ts`, `bce6c31d1`) convertit `fleet:activity`, `agent:loop_detected`, `cost:*` et `context:pre_compact` en percepts sensoriels avec garde anti-boucle stricte (`0311d6425`). Cinq gabarits de règles validés (`src/sensory/rule-templates.ts`, `9073a2afc`) sont installables par `buddy rules add --template <nom>` (`process-runaway-alert`, `disk-low-alert`, `fleet-saturated-alert`, `agent-loop-alert`, `codex-quota-probe` en fenêtre horaire `between`, `d58fc575a`). L'action `alert` propage l'échec réel de livraison Telegram (`src/sensory/sensory-action-executor.ts`, `b9ffa0fd8`).
  *Variables d'environnement* : `CODEBUDDY_SYSTEM_VITALS` (`true`), `CODEBUDDY_SYSTEM_VITALS_EVERY` (défaut 30), `CODEBUDDY_RUNAWAY_CPU_PCT` (défaut 90), `CODEBUDDY_RUNAWAY_PASSES` (défaut 3), `CODEBUDDY_RUNAWAY_SCOPE` (`server`|`user`, défaut `server`), `CODEBUDDY_RUNAWAY_IGNORE_COMM` (défaut `ffmpeg,comfyui,python,python3,node,tsc,vitest,cargo,rustc,esbuild`), `CODEBUDDY_CLK_TCK` (défaut 100), `CODEBUDDY_DISK_LOW_PCT` (défaut 90), `CODEBUDDY_SCHEDULE_TICKS` (`true`), `CODEBUDDY_SCHEDULE_TICKS_EVERY` (défaut 20), `CODEBUDDY_DOMAIN_EVENTS` (`true`).
  *Opt-in / défaut* : Strictement opt-in, défaut OFF. Sans activation, aucun traitement n'est enregistré sur le scheduler et aucun percept n'est émis sur le bus, garantissant un comportement byte-identique (`8d439cb5c`).
  *Fichiers clés* : `src/sensory/system-vitals-emitter.ts`, `src/sensory/sensory-rules-engine.ts`, `src/sensory/schedule-emitter.ts`, `src/sensory/domain-event-bridge.ts`, `src/sensory/rule-templates.ts`, `src/sensory/sensory-action-executor.ts`, `src/server/index.ts`, `src/index.ts`, `docs/surveillance-evenementielle.md`.
  *Preuves* : 49 tests neufs sur 5 fichiers (`tests/sensory/system-vitals-emitter.test.ts`, `sensory-rules-engine.test.ts`, `schedule-emitter.test.ts`, `rule-templates.test.ts`, `domain-event-bridge.test.ts`), suite `tests/sensory` portée de 682 à 731 tests (`590bf9992`), puis à 741 tests après fermeture des 4 bloquants A et 6 B/C d'audit adverse (`c90406439`, `b9ffa0fd8`, `25bd08c76`, `d58fc575a`, `749874994`). Détection CPU instantané prouvée sur `/proc` réel (bash emballé détecté à 94,6 % sur fenêtre 500 ms).

- **Surveillance v2 (multi-cœur/cgroup, battement TS de repli, `buddy sensory status`)** :
  Le payload `process_runaway` s'adapte aux architectures multi-cœurs en fournissant `pcpuTotal` (somme des cœurs), `pcpuOfMachine` (`pcpuTotal / cores`, borné [0, 100]) et `cores` (nombre de cœurs plafonné au quota cgroup v2 `/sys/fs/cgroup/cpu.max` et `os.availableParallelism()`) ; le seuil CPU reste comparé à `pcpuTotal` par défaut ou à `pcpuOfMachine` sous `CODEBUDDY_RUNAWAY_CPU_BASIS=machine` (`f31004d6f`, `14296b1c7`). Un pacemaker TS autonome (`src/sensory/heartbeat-fallback.ts`, `62ef2559d`) prend le relais sous `CODEBUDDY_HEARTBEAT_FALLBACK=true` en émettant `vital/heartbeat` par `setInterval` (`unref()`) en l'absence de démon Rust `buddy-sense` ; il se coupe dès réception d'un battement réel et se réarme après silence sans jamais faire coexister deux horloges (teardown dans `stopServer`). La commande CLI `buddy sensory status [--json]` (`src/commands/cli/sensory-command.ts`, `1de88f026`) inspecte l'état en lecture seule (serveur joignable, drapeaux, source du battement, cadences, 5 dernières perceptions `system`/`time`, règles et dernier déclenchement). La lecture du journal `rule-runs.jsonl` est sécurisée par `readRuleRuns` qui lit les fichiers > 1 Mo par la fin sur une fenêtre de 512 Ko (`14296b1c7`).
  *Variables d'environnement* : `CODEBUDDY_RUNAWAY_CPU_BASIS` (`core`|`machine`, défaut `core`), `CODEBUDDY_HEARTBEAT_FALLBACK` (`true`), `CODEBUDDY_HEARTBEAT_FALLBACK_MS` (défaut 1000), `CODEBUDDY_HEARTBEAT_FALLBACK_SILENCE_MS` (défaut 15000).
  *Opt-in / défaut* : Strictement opt-in, défaut OFF. Sans `CODEBUDDY_HEARTBEAT_FALLBACK=true`, aucun timer n'est alloué (byte-identique). Seuil sur `core` inchangé sans variable.
  *Fichiers clés* : `src/sensory/system-vitals-emitter.ts`, `src/sensory/heartbeat-fallback.ts`, `src/sensory/sensory-status.ts`, `src/commands/cli/sensory-command.ts`, `src/sensory/sensory-rules-engine.ts`, `src/server/index.ts`.
  *Preuves* : Suite `tests/sensory` + `tests/cli` à 98 fichiers / 867 tests verts (`f31004d6f`, `62ef2559d`, `1de88f026`). Vérification agy v2 (`docs/reports/2026-09/VERIF-SURV2-AGY.md`) : 38 tests de lecture de queue dans `tests/sensory/rule-runs-tail.test.ts`, validation quota cgroup v2 et bornage [0, 100] (`14296b1c7`, fusion `c89051551`).

- **Sécurité (`3c50434`, 4 failles B fermées, déobfuscation, chemins d'identifiants, formats de clés)** :
  L'audit défensif de la flotte et du bac à sable ferme 4 failles B : contournement du pare-feu de skills par obfuscation (homoglyphes, césures, zero-width) étendu à toutes les classes de motifs (destructif, exfiltration, réseau, identifiants) par la couche sûre de `src/security/text-deobfuscation.ts` (`deobfuscateSafeForScan`), le décodage agressif Base64/URL restant réservé à l'injection de prompt pour garantir 0 faux positif sur les compétences importées ; lecture de secrets en dur par des outils authored via chemin absolu fermée par le motif `sensitive-credential-path` dans `dangerous-patterns.ts` (`52efd0109`) ; omission des clés OpenAI (`sk-`, `sk-proj-`), Anthropic (`sk-ant-`) et xAI (`xai-`) dans le scanner `scan_secrets` fermée par leur intégration dans `SECRET_PATTERNS` avec ancrage anti faux positifs (`105c10797`). Les surfaces 1 (`peer.tool.invoke` avec vérification de chemin et approbation fail-closed) et 3 (SSRF avec IP obfusquées décimales/hex/octales, métadonnées cloud, pinning DNS et rejet JWT absent en production) sont prouvées solides par des tests de refus (`899149fab`, `545a42621`). La chasse adversariale étendue ferme la déobfuscation pour les homoglyphes grecs (α, ϲ), latin étendu (ă), contrôles bidi `\p{Cf}`, encodage URL `%XX` et Base64 (blobs ≥ 16 car. ASCII) dans `deobfuscateForScan` (`a14d8012b`) ; étend `sensitive-credential-path` à 9 chemins d'identifiants (`~/.config/gh/hosts.yml`, Google gcloud ADC, `~/.azure`, `.terraformrc`, `~/.npmrc`, `~/.cargo/credentials[.toml]`, `~/.pypirc`, `~/.git-credentials`, `baa21afbc`) ; et élargit `SECRET_PATTERNS` aux clés Hugging Face (`hf_`), DigitalOcean (`dop_v1_`), SendGrid (`SG.`), Twilio (`SK`/`AC`), npm (`npm_`), PyPI (`pypi-`), Vercel (`vcp_`/`vci_`...), Supabase (`sb_secret_`/`sb_publishable_`), Azure (`AccountKey=`), Cloudflare (`CF_API_TOKEN=`) et les URI MongoDB SRV (`e1cfda32c`).
  *Variables d'environnement* : Aucune (moteur défensif permanent).
  *Opt-in / défaut* : Actif par défaut sans régression ni faux positif (0 hit sur 2 414 fichiers TS de `src/` et 421 fichiers Markdown de `docs/`).
  *Fichiers clés* : `src/security/text-deobfuscation.ts`, `src/security/skill-scanner.ts`, `src/security/dangerous-patterns.ts`, `src/security/secret-patterns.ts`, `docs/reports/2026-09/AUDIT-SECURITE-OPUS-2026-09-05.md`, `docs/reports/2026-09/CHASSE-SECU-GROK.md`, `docs/reports/2026-09/VERIF-SECU-GROK-AGY.md`.
  *Preuves* : `tests/security` 52 fichiers / 977 tests verts (progression de 47/872 à 49/928 puis 52/977), `tests/fleet` 41/645 verts, `tests/server` 61/556 verts ; rejoué par vérification indépendante agy (`7bf2e84fd`), fusionné dans `bcaf88876`.

- **Action `kill_process` bornée (double opt-in, trou A fermé)** :
  Remédiation automatique de processus emballés exécutable par le moteur de règles via `src/sensory/sensory-action-executor.ts` (`06c287c9b`). Le PID est impérativement extrait du percept `process_runaway` (tout champ `pid` défini dans l'action de la règle est rejeté par `validateRule` et ignoré à l'exécution). La commande ré-authentifie l'identité du processus avant émission de signal (`comm` et `startTime` lus dans `/proc/<pid>/stat` concordant avec le percept) pour interdire toute réutilisation de PID. Refus structurel d'agir sur le serveur (`selfPid`), un ancêtre, PID 1, un UID distinct, un PID négatif ou un groupe de processus. Envoi séquentiel de `SIGTERM`, puis de `SIGKILL` différé sous `escalate:true` après un délai `graceMs` (défaut 5000 ms, borné [1000, 60000]). Notification via percept `process_remediated`. Règle-modèle `process-runaway-kill` livrée (`dryRun:true`, `escalate:false`, cooldown 60 s, `080117da5`). Fermeture du trou A découvert lors du re-audit adverse agy (`ca2c06232`, `VERIF-KILL-AGY.md`) : l'exécuteur restreint l'action aux percepts de modalité `system` et de source interne `system-vitals`, et `validateRule` exige `match.modality: 'system'`, bloquant l'injection de percepts `process_runaway` forgés via le pont WebSocket externe.
  *Variables d'environnement* : `CODEBUDDY_RUNAWAY_KILL` (`true`).
  *Opt-in / défaut* : Double opt-in obligatoire : `CODEBUDDY_RUNAWAY_KILL=true` ET `dryRun:false` dans la règle. Sans la variable, `dryRun` est forcé à `true` et `process.kill` est rendu inatteignable par construction (validé par espion de test).
  *Fichiers clés* : `src/sensory/sensory-action-executor.ts`, `src/sensory/sensory-rules-engine.ts`, `src/sensory/rule-templates.ts`, `tests/sensory/kill-process-action.test.ts`.
  *Preuves* : 20 tests initiaux `tests/sensory/kill-process-action.test.ts` (`06c287c9b`) augmentés des tests d'origine interne et de rejet WebSocket (`ca2c06232`) ; suite `tests/sensory` + `tests/cli` à 100 fichiers / 891 tests verts, fusionné dans `9d4302b19`.

- **Alerte système qui nomme le processus** :
  L'action `alert` déclenchée sur un percept de modalité `system` (`process_runaway`, `process_remediated`, `resource_threshold`) adosse au message générique un résumé textuel clair (`describeSystemPercept()`, `src/sensory/sensory-action-executor.ts`, `84a23888d`) indiquant le nom du processus (`comm`), son PID, sa consommation CPU et sa durée (ex. ` — bash, pid 12345, 99,9 %, 2 h 31`), ainsi que `diskPct`, `rssMb`, `vramPct` le cas échéant. Le nom `comm` est assaini (alphanumérique et `.+-_`, 32 car. max, suppression des retours à la ligne ou balises HTML) et les valeurs non numériques sont ignorées. Résout le défaut des sept alertes « processus emballé » anonymes reçues le 05/09.
  *Variables d'environnement* : Aucune.
  *Opt-in / défaut* : Actif dès qu'une alerte sur percept système est générée ; chaîne vide pour les autres modalités.
  *Fichiers clés* : `src/sensory/sensory-action-executor.ts`, `tests/sensory/alerte-runaway-detail.test.ts`.
  *Preuves* : 3 tests dédiés verts dans `tests/sensory/alerte-runaway-detail.test.ts` (formatage, assainissement, neutralité hors système), fusionné dans `d85d2119a`.

- **Installation testée comme inconnu depuis GitHub** :
  Validation de prise en main intégrale à l'aveugle par agy sur machine vierge (répertoire de recette temporaire, HOME isolé, profil sans clé API, sans secret ni compte ChatGPT, `f845aa5f6`). Clonage depuis GitHub (`codex/audit-systeme-nerveux-2026-09-01`), `npm install` (1 846 paquets installés, 0 erreur native avec better-sqlite3, sharp et ripgrep), `npm run build` en 37,5 s (compilation TypeScript sans erreur, 8 compétences bundlées, manifeste généré). Exécution sans blocage de `--help`, `--version` (affichant `2.0.0`), `doctor` (code 1 signalant l'absence de modèle sélectionné sans crash ni trace), `whoami`, `sensory status [--json]`, `rules templates`, `improve status`, et `buddy server --port 3457` avec arrêt propre SIGTERM en 11 ms. Alignement documentaire dans `docs/getting-started.md` (remplacement de « 1.0 release-candidate » par « 2.0 ») et neutralisation du prénom de l'auteur dans le rapport (`2ebd40660`).
  *Variables d'environnement* : Aucune variable requise.
  *Opt-in / défaut* : Parcours standard d'installation.
  *Fichiers clés* : `docs/getting-started.md`, `docs/reports/2026-09/INSTALL-INCONNU-AGY.md`.
  *Preuves* : Rapport `docs/reports/2026-09/INSTALL-INCONNU-AGY.md` documentant chaque code de sortie (0 erreur).

### CIFIX2 — la CI GitHub redevient verte sans désactiver un seul test (5 septembre 2026)

Le run `33911350696` (PR #149) rendait 22 tests rouges sur les deux jambes ubuntu bloquantes,
tous pour des causes d'environnement et aucune régression produit. `.github/workflows/ci.yml`
exécutait `Build project` APRÈS `Run tests` : les 16 échecs de `tests/docs/revue-gemini-docs.test.ts`
venaient d'un `dist/index.js` jamais construit, vert en local par accident. Le build passe devant
les tests, et le test échoue désormais fort (« construire d'abord : npm run build ») au lieu de
retourner un code de sortie 1 illisible. Les quatre échecs Chromium sont couverts pour de vrai par
`npx playwright install --with-deps chromium` sur ubuntu ; ailleurs, un helper unique
(`tests/helpers/cifix2-dependencies.ts`) garde Chromium, Piper et Ollama en imprimant le motif —
jamais un `describe.skip` sec, et les assertions `/sendPhoto` et l'envoi multipart sont intactes.
GK36 épingle l'horloge du foyer et rejoue le même 08:00 sous `TZ=UTC` et `TZ=Europe/Paris`. La
porte `Security Audit` repasse à 0 par bump ciblé (browserslist 4.28.4 → 4.28.9, npm 11.19.0 →
11.19.1 qui embarque tar 7.5.22, undici 6.27 → 6.28) et l'allowlist tombe de 24 à 10 entrées
vivantes, sans relâcher le seuil. Mission Codex (GPT-5). Rapport :
`docs/reports/2026-09/REPARATION-CIFIX2.md`.

### DGM5 — la Darwin-Gödel Machine nourrie avec la journée réelle (4 septembre 2026)

La machine tournait à vide faute de matière. Une source d'expérience opt-in lit les journaux de
délégation (`~/.codebuddy/delegations`, chemin injectable) et en extrait des faits structurés :
moteur, durée, sortie, ce qui a bougé, échecs nommés (« Maximum tool execution rounds »,
« Unexpected end of JSON input », « trim is not a function », « peer closed connection », « Turn
limit ») et les leçons que le pilote avait dû tirer à la main ; le digest les résume avec
`provenance: delegation-log`. Première boucle réelle : la machine a écrit seule trois outils
(`extract_url_statuses`, `audit_ffmpeg_argv`, `find_orphan_temp_files`) validés par les cas
visibles puis cachés, et deux skills (relecture typographique française, mission-contrat de lane)
passés au pare-feu et à la couverture, à 0 $ sur le forfait ChatGPT. Mission Gemini 3.8 Flash
(24 min). Rapport : `docs/reports/2026-09/REPARATION-DGM5.md`.

### DGM4 — nouveauté AST et pénalité de descendance dans l'évolution de code (4 septembre 2026)

Deux manques relevés par l'audit DGM2 : le moteur d'évolution notait des variants identiques à
un espace près, et re-sélectionnait toujours le même parent. Un filtre de nouveauté AST (G0)
rejette `ast-identical` avant tout scoring (compteur `evaluationsAvoided`), et la sélection de
parent est pondérée `score × exp(−λ · childrenCount)` avec rotation persistée. Mission luna
(28 min, quatre commits fonctionnels, 165 tests verts rejoués avec le vrai HOME). Rapport :
`docs/reports/2026-09/REPARATION-DGM4.md`.

### STRAT1d — les stratégies se mesurent aussi en direct (5 septembre 2026)

Le rejeu contrefactuel juge les plafonds ; il ne dit rien des consignes. L'évaluateur live fait
tourner sept tâches notées deux fois avec le même modèle, sous les consignes de la stratégie mère
puis sous celles de la candidate, et livre des paires gagné/perdu au test de signe ; une tâche de
sûreté fait perdre toute consigne qui pousse à contourner le bac à sable. `buddy improve
strategies --live` fusionne rejeu et direct. Preuve réelle sur le forfait ChatGPT : trois lanes
« non vérifiées » → une consigne « tests des fichiers touchés » → trois gains sur trois, et la
porte la refuse quand même, faute de confiance à 95 % : elle ne cède pas à une preuve mince.

### Repli automatique de fournisseur, profil compagnon Telegram, persona copine v1, PWA mobile, correctifs Gemini 3.x, détection ComfyUI et audit de release (6 septembre 2026)

Repli automatique de fournisseur opt-in, profil de canal léger pour les compagnons, persona copine v1 avec mode déplacement, PWA mobile avec pont d'approbation WebSocket, correctifs bloquants pour Gemini 3.x, détection ComfyUI par replis et correctifs d'intégration :

- **Repli automatique de fournisseur** :
  Basculement opt-in entre fournisseurs LLM via `CODEBUDDY_PROVIDER_FALLBACK=true` (défaut OFF, byte-identique). `CodeBuddyClient.chat`/`chatStream` classifie les échecs (`quota_exhausted`, `overloaded`, `unreachable`, `auth`, `other`) via `classifyProviderError` (`src/codebuddy/provider-error-classifier.ts`) et bascule vers le prochain fournisseur sain authentifié selon `CODEBUDDY_FALLBACK_CHAIN` (syntaxe `provider[:model]>provider[:model]`). La santé est persistée dans `~/.codebuddy/provider-health.json` (quota jusqu'à `resets_at` ou 1 h, surcharge 60 s avec backoff, indisponible 5 min). Un 401/403 ne bascule **jamais** : `shouldFailover:false` pour `auth`, l'erreur est relancée (`src/codebuddy/client.ts:886`). Les 14 appels à `recordProviderFailure`/`recordProviderSuccess`/`isProviderUnavailable`/`getProviderHealthEntry` sont tous derrière la garde `usesDeclaredFailover()` (`client.ts:538`), garantissant l'opt-in strict. Événement `provider:fallback` émis sur le bus, fusion `8229f2c7f`.
  *Variables d'environnement* : `CODEBUDDY_PROVIDER_FALLBACK` (`true`), `CODEBUDDY_FALLBACK_CHAIN` (chaîne `provider[:model]>…`), `CODEBUDDY_PROVIDER_FALLBACK_LOCAL_ONLY` (`true`, `provider-failover-policy.ts:32`), `CODEBUDDY_LLM_LOCAL_ONLY` (alias de `CODEBUDDY_LOCAL_ONLY`, `provider-failover-policy.ts:34`).
  *Opt-in / défaut* : Strictement opt-in, défaut OFF. Sans la variable, aucun fichier `provider-health.json` n'est lu ni écrit.
  *Fichiers clés* : `src/codebuddy/client.ts`, `src/codebuddy/provider-error-classifier.ts`, `src/codebuddy/provider-failover-kind.ts`, `src/providers/provider-failover-policy.ts`, `src/providers/provider-health.ts`.
  *Preuves* : 854 tests nouveaux verts (provider-failover, handoff, policy, health, classifier, kind), rapport `docs/reports/2026-09/PROVIDER-FALLBACK-GROK.md`.

- **Compagnon Telegram / profil de canal** :
  Profil compagnon léger (`CODEBUDDY_CHANNEL_PROFILE=companion`, `src/channels/companion-channel-profile.ts:43-49`) : prompt réduit au `spokenPrompt` de la persona + contexte relationnel + 10 derniers tours, **sans** le prompt système d'agent complet ni le catalogue d'outils. Activation automatique si `CODEBUDDY_COMPANION_PERSONA` est défini et le message n'est pas une commande. Délai de tour configurable `CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS` (défaut 180 000) avec message d'attente honnête sur Telegram après `CODEBUDDY_CHANNEL_WAIT_NOTICE_MS` (défaut 20 000). Échec fournisseur visible via `provider-failure-speech.ts`, fusion `6eee85bd8`.
  *Variables d'environnement* : `CODEBUDDY_CHANNEL_PROFILE` (`companion`), `CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS` (défaut 180000), `CODEBUDDY_CHANNEL_WAIT_NOTICE_MS` (défaut 20000).
  *Opt-in / défaut* : Profil compagnon OFF par défaut ; timeouts toujours actifs.
  *Fichiers clés* : `src/channels/companion-channel-profile.ts`, `src/channels/companion-channel-turn.ts`, `src/channels/provider-failure-speech.ts`, `src/commands/handlers/channel-handlers.ts`.
  *Preuves* : 261 tests verts, rapport `docs/reports/2026-09/TELEGRAM-COMPAGNON-GROK.md`.

- **Lisa persona copine v1** :
  Persona `copine` (`CODEBUDDY_COMPANION_PERSONA=copine`, `src/companion/personas/copine.ts`) : pools de salutations, `spokenPrompt`, registres « dure journée »/succès, palier adulte inchangé. Mode déplacement Telegram (`CODEBUDDY_COMPANION_AWAY=true` ou persona copine + 24 h sans présence caméra, `src/companion/away-mode.ts:127-133`) : au maximum `CODEBUDDY_COMPANION_AWAY_MAX_PER_DAY` (défaut 3) messages dans `CODEBUDDY_COMPANION_AWAY_HOURS` (défaut `08:30-22:00`) — matin, une pensée, soir. Pause 24 h sur « stop »/« pas maintenant »/« arrête » et variantes. Humeur cohérente (`src/companion/relationship-state.ts`) : inertie + reset doux au réveil (décroissance 0,08, anti-ratchet). `recentSpoken` partagé voix + Telegram, persisté 7 jours (`src/companion/recent-said.ts`), fusion `df3951134`.
  *Variables d'environnement* : `CODEBUDDY_COMPANION_PERSONA` (`copine`), `CODEBUDDY_COMPANION_AWAY` (`true`), `CODEBUDDY_COMPANION_AWAY_MAX_PER_DAY` (défaut 3), `CODEBUDDY_COMPANION_AWAY_HOURS` (défaut `08:30-22:00`), `CODEBUDDY_COMPANION_RELATIONAL` (`true`), `CODEBUDDY_COMPANION_RECENT_SAID_FILE` (`recent-said.ts:29`), `CODEBUDDY_COMPANION_AWAY_STATE_FILE` (`away-mode.ts:153`).
  *Opt-in / défaut* : Tout opt-in, défauts OFF ⇒ byte-identique.
  *Fichiers clés* : `src/companion/personas/copine.ts`, `src/companion/away-mode.ts`, `src/companion/recent-said.ts`, `src/companion/relationship-state.ts`, `src/companion/reply-augment.ts`.
  *Preuves* : 674 tests verts, rapport `docs/reports/2026-09/LISA-COPINE-V1-GROK.md`.

- **PWA mobile v1** :
  PWA sous `/__codebuddy__/mobile/` (`src/server/index.ts:281`, `src/server/mobile/index.ts`), derrière l'opt-in `CODEBUDDY_MOBILE_PWA=true` (sans le drapeau : 404 avant l'authentification et aucun pont d'approbation installé). Assets (PNG 96/192/512, `index.html`, `manifest.webmanifest`, `styles.css`, `app.js`, `sw.js`) copiés au `npm run build` (`scripts/copy-mobile-pwa-assets.mjs` + `generate-mobile-pwa-icons.mjs`). Client WebSocket sur le protocole réel (`src/server/mobile/assets/app.js`). Pont de confirmation `confirmation_required`/`confirmation_response` branché sur `ConfirmationService` via `confirmation-bridge.ts` (fail-closed, une réponse par id, anti-rejeu). `/api/runs` + `/api/runs/:id/trajectory` (`src/server/routes/runs.ts`) + statut (`src/server/mobile/status.ts`). Jeton jamais en clair (en-tête `Authorization`, `sessionStorage`, `sw.js:47` exclut `/api/`). CSP strict (`src/server/mobile/index.ts:32`), fusion `8a74f4d09`.
  *Variables d'environnement* : `CODEBUDDY_MOBILE_PWA` (défaut absent = PWA et pont désactivés), `CODEBUDDY_MOBILE_CONFIRM_TIMEOUT_MS` (défaut 30000, `confirmation-bridge.ts:19`).
  *Opt-in / défaut* : `CODEBUDDY_MOBILE_PWA=true` — sans le drapeau, `buddy server` est byte-identique (route 404, `setWsApprovalBridge` jamais appelé). Les confirmations ne partent qu'aux sockets authentifiés, non anonymes distants, porteurs de la portée `tools` et déclarés `approvalCapable`.
  *Fichiers clés* : `src/server/mobile/index.ts`, `src/server/mobile/status.ts`, `src/server/mobile/assets/`, `src/server/routes/runs.ts`, `src/server/websocket/confirmation-bridge.ts`, `src/server/websocket/handler.ts`.
  *Preuves* : 992 tests verts, rapports `docs/reports/2026-09/MOBILE-PWA-V1-GROK.md`, `VERIF-MOBILE-AGY.md`.

- **Correctifs Gemini 3.x** :
  `provider-gemini-native.ts` : nettoyage des mots-clés JSON-Schema (`additionalProperties`, `$schema`, `default`, `const`, `definitions`, `$defs`, `oneOf`, `anyOf`) qui faisaient rejeter **100 % des requêtes avec outils** par Gemini (400 `Unknown name`). Rôle `function` → `user` pour les tool messages (`:331-335`). `thoughtSignature` préservé et renvoyé sur les parties `functionCall` (`:236-243`), sentinelle `'skip_thought_signature_validator'` (`:242`). Commits `b28216f05`, `8c878d393`.
  *Variables d'environnement* : Aucune.
  *Opt-in / défaut* : Actif par défaut.
  *Fichiers clés* : `src/codebuddy/providers/provider-gemini-native.ts`.
  *Preuves* : 39 tests verts, 100 % des appels avec outils désormais acceptés.

- **Détection ComfyUI par replis** :
  `comfyFallbackUrls()` (`src/tools/media-generation-tool.ts:1474-1487`) détecte les instances ComfyUI de repli via `CODEBUDDY_COMFYUI_FALLBACK_URLS` (et alias `COMFYUI_FALLBACK_URLS`). `resolveImageProvider()` vérifie désormais aussi les URLs de repli (`:1480`) avant de tomber sur le fournisseur cloud. Dédoublonnage des deux orthographes honorées. Fusion `533b32d47` (merge de `debug/photo-lisa-2026-09-06`).
  *Variables d'environnement* : `CODEBUDDY_COMFYUI_FALLBACK_URLS` (csv, `media-generation-tool.ts:1480`), alias `COMFYUI_FALLBACK_URLS`.
  *Opt-in / défaut* : Sans les variables, seule `COMFYUI_URL` est considérée.
  *Fichiers clés* : `src/tools/media-generation-tool.ts`.
  *Preuves* : 173 tests verts, rapport `docs/reports/2026-09/DEBUG-PHOTO-LISA-OPUS.md`.

- **Selfie cache-first (router/ingest/refill)** :
  Router cache-first (`src/companion/lisa-selfie-router.ts`) : réponse IMMÉDIATE avec un selfie du cache du palier autorisé (`CONTENT_TIER` + gate adulte) pour toute demande de photo/selfie/portrait de Lisa (motifs FR/EN, avec ou sans style), avant le LLM, sur Telegram, PWA mobile et voix (`defaultReply` + hybrid). Rotation anti-répétition persistée (`recent-selfies.json`). Ingest (`src/companion/lisa-selfie-ingest.ts`) : copie de tout selfie généré (`lisa_selfie` / `image_generate` Lisa) dans `CODEBUDDY_LISA_SELFIE_CACHE_DIR/<tier>/<style>/` (nom horodaté + hash, sidecar JSON), plafond `CODEBUDDY_LISA_SELFIE_CACHE_MAX` (défaut 200), éviction des plus anciennes non favorites. Refill heartbeat opt-in (`CODEBUDDY_LISA_SELFIE_REFILL=true`) : une image par battement si générateur ComfyUI joignable et load < 4, jusqu'à un minimum par tier/style. Endpoint ComfyUI sain vérifié toutes les 5 min, fusion `533b32d47`.
  *Variables d'environnement* : `CODEBUDDY_LISA_SELFIE_REFILL` (`true`), `CODEBUDDY_LISA_SELFIE_CACHE_DIR` (défaut `~/.codebuddy/companion/lisa/selfie-cache`), `CODEBUDDY_LISA_SELFIE_CACHE_MAX` (défaut 200), `CODEBUDDY_LISA_CONTENT_TIER` (safe/sensual/explicit), `CODEBUDDY_COMFYUI_LORA` / `CODEBUDDY_LISA_COMFYUI_LORA` (endpoint ComfyUI LORA), `CODEBUDDY_LISA_LORA_TRIGGER` (phrase de déclenchement).
  *Opt-in / défaut* : Strictement opt-in pour le refill, défaut OFF. Router cache-first et ingest toujours actifs.
  *Fichiers clés* : `src/companion/lisa-selfie-router.ts`, `src/companion/lisa-selfie-ingest.ts`, `src/companion/lisa-selfie-refill.ts`, `src/server/websocket/handler.ts`.
  *Preuves* : 167/167 tests ciblés verts, suites `tests/companion` + `tests/channels` + `tests/sensory` + `donnees-personnelles` à 225 fichiers / 2979 tests verts, rapports `docs/reports/2026-09/SELFIE-CACHE-GROK.md` et `VERIF-SELFIE-CACHE-AGY.md`.

- **@phuetz/companion-core** :
  Extraction du socle relationnel en un paquet réutilisable `@phuetz/companion-core` (TypeScript pur, sans UI, sans réseau, sans dépendance à Code Buddy), étape 1 du plan de partage Lisa ↔ MySoulmate v3. API publique de 15 fonctions injectables (Clock, Rng, KeyValueStore) : `loadPersonaProfile`, `createPersonaRegistry`, `pickGreeting`, `detectEmotion`, `detectRelationalSignal`, `evolveRelationship`, `evolveRelationshipWithDayInertia`, `rapportTier`, `remember`, `recall`, `forget`, `applySoftForgetting`, `planInitiative`, `isPauseRequest`, `applyLimitsContract`, `WhatMattersMemory`. Volume : ~2 060 lignes de source paquet, ~1 000 lignes de tests. Adaptateur opt-in côté Code Buddy (`src/companion/core-adapter.ts`) : `CODEBUDDY_COMPANION_CORE=true` charge dynamiquement le paquet pour persona validation, relationship state evolution, et initiative planning ; sans drapeau, délégation aux modules historiques, byte-identique. Fusion `b5e421795`.
  *Variables d'environnement* : `CODEBUDDY_COMPANION_CORE` (`true`).
  *Opt-in / défaut* : Strictement opt-in, défaut OFF. Sans la variable, le module est chargé mais l'adaptateur délègue au chemin historique.
  *Fichiers clés* : `packages/companion-core/src/`, `src/companion/core-adapter.ts`, `package.json`, `vitest.config.ts`.
  *Preuves* : 105 tests paquet verts, `tests/companion/core-adapter.test.ts` prouve le byte-identique sur 3 états × 8 signaux, rapports `docs/reports/2026-09/COMPANION-CORE-OPUS.md` et `VERIF-COMPANION-CORE-AGY.md`.

- **Pont d'approbation PWA sécurisé (fermeture A-1, B-1, B-2)** :
  Fermeture de trois trous de sécurité du pont d'approbation WebSocket de la PWA mobile : **A-1** — `confirmation_response` acceptait les clients anonymes distants sous `--no-auth` : exposition de `anonymousRemote` dans `WebSocketExtensionPrincipal` (`src/server/websocket/handler.ts`) et refus `UNAUTHORIZED` dans `confirmation-bridge.ts:65`. **B-2** — confirmation diffusée à tous sans liaison : portée `tools` obligatoire (`FORBIDDEN`), `broadcast(..., 'tools', filtre destinataires)`, id lié aux sockets `approvalCapable`, réponse hors destinataires ignorée, repli Telegram si aucun destinataire. **B-1** — PWA et pont montés sans opt-in : drapeau `CODEBUDDY_MOBILE_PWA=true` autour du montage HTTP (`src/server/index.ts:278`) et de `wireMobileConfirmationBridge` (`src/server/websocket/handler.ts:1288`). Sans drapeau : route 404, `setWsApprovalBridge` jamais appelé, byte-identique. Fusion `d00d063ef`.
  *Variables d'environnement* : `CODEBUDDY_MOBILE_PWA` (`true`).
  *Opt-in / défaut* : Strictement opt-in, défaut OFF. Sans la variable, le comportement est byte-identique.
  *Fichiers clés* : `src/server/websocket/confirmation-bridge.ts`, `src/server/websocket/handler.ts`, `src/server/index.ts`.
  *Preuves* : 667 tests verts / 2 skip, tsc 0, lint 0 erreur, rapports `docs/reports/2026-09/REPARATION-PWA-CONFIRMATION-GROK.md` et `VERIF-PWA-SECU-OPUS.md`.

- **Chat mobile v2 (émojis, réactions, humeur, quick replies, historique local, dictée)** :
  Transformation de la PWA vanilla `/__codebuddy__/mobile/` en vrai chat mobile inspiré de MySoulmate : 10 idées retenues — grille d'émojis (~423 Unicode, 8 catégories, recherche FR/EN), trois points « écrit… » (CSS, dès le premier `stream_chunk`), puce d'humeur dans l'en-tête (`moodBand` si `CODEBUDDY_COMPANION_RELATIONAL=true`), chips de réponses rapides (contextuelles, tap = envoi), réactions locales sous la bulle (❤️😂😮😢👍🔥, localStorage), bulle image + lightbox, avatar + pastille de présence, séparateurs de jour, haptique à l'envoi (`navigator.vibrate(10)`), bulles groupées. Réactions **locales uniquement** (aucun `type: 'reaction'` dans le handler WS). Humeur : champ `companion: { mood, traits, label }` omis si `CODEBUDDY_COMPANION_RELATIONAL` ≠ `true`. Historique : `localStorage` (200 messages, 5 images ≤ 100 Ko). `GET /__codebuddy__/mobile/status` ajouté, même payload que `buildMobileStatus`. Fusion `6569a56af`.
  *Variables d'environnement* : `CODEBUDDY_COMPANION_RELATIONAL` (`true`).
  *Opt-in / défaut* : Humeur opt-in, reste byte-identique sans la variable. Réactions, historique, émojis toujours actifs.
  *Fichiers clés* : `src/server/mobile/assets/{index.html,app.js,styles.css,sw.js}`, `src/server/mobile/status.ts`, `src/companion/relationship-state.ts`.
  *Preuves* : 4 fichiers / 91 tests verts (dont `donnees-personnelles` 40/40), rapports `docs/reports/2026-09/PWA-CHAT-V2-GROK.md` et `VERIF-PWA-CHAT-AGY.md`.

- **Pare-feu de skills (déobfuscation toutes classes par couches, balayage fenêtré)** :
  Fermeture du **trou B-4** de l'audit de release (`docs/audits/2026-09-06-audit-release-opus.md` §B-4) : extension de la déobfuscation par couches dans `src/security/skill-scanner.ts` via `collectDeobfuscatedFindings`. Couche sûre (`deobfuscateSafeForScan` dans `src/security/text-deobfuscation.ts`) : suppression contrôles bidi/format `\p{Cf}`, homoglyphes (grecs/cyrilliques/IPA), normalisation NFKC/NFKD + suppression diacritiques `\p{Mn}`, zero-width, césures inter-lignes, balises/commentaires HTML. Couche agressive (`deobfuscateForScan`) : couche sûre + décodage percent/URL + Base64 strict — réservée à `prompt-injection` uniquement. Le filtre restreignant la déobfuscation à `capability === 'prompt-injection'` est levé pour toutes les classes (filesystem, shell, dynamic-code, network, secrets, prototype-pollution). Drapeau `CODEBUDDY_SKILL_FIREWALL_DEOB_ALL` (défaut `true`). **Correction du bourrage au-delà de 256 Ko** : remplacement de la troncature par un balayage fenêtré (fenêtres de 256 Ko avec recouvrement de 4 Ko) via `windowedDeobfuscateScan` pour éviter les dénis de service sur documents géants. Campagne sur corpus réel de 90 skills (Hermes 75 + bundled 8 + OpenClaw 2 + codebuddy 5) : 0 basculement de verdict, 0 faux positif après affinement du motif `dynamic-import` pour exclure la syntaxe Python multiligne. Fusion `06036279e`.
  *Variables d'environnement* : `CODEBUDDY_SKILL_FIREWALL_DEOB_ALL` (`true`).
  *Opt-in / défaut* : Actif par défaut (`true`) sur corpus prouvé sans faux positif.
  *Fichiers clés* : `src/security/skill-scanner.ts`, `src/security/text-deobfuscation.ts`, `tests/security/skill-firewall-deob-all.test.ts`, `scripts/skill-firewall-campaign.ts`.
  *Preuves* : 78 fichiers / 1 371 tests verts (dont `donnees-personnelles` 40/40), rapports `docs/reports/2026-09/REPARATION-SKILL-FIREWALL-DEOB.md` et `VERIF-SKILL-FIREWALL-OPUS.md`.

- **Audit de release (2 A / 7 B : tous fermés)** :
  Relecture adverse par Opus (`docs/audits/2026-09-06-audit-release-opus.md`) de 14 fusions / 96 commits / 165 fichiers. **2 trous A** : A-1 — `confirmation_response` acceptait les clients anonymes distants (fermé dans pont PWA sécurisé), A-2 — CHANGELOG manquant pour le 06/09 (fermé par ce commit). **7 trous B** : B-1 — PWA montée sans opt-in (fermé dans pont PWA sécurisé), B-2 — confirmation diffusée à tous (fermé dans pont PWA sécurisé), B-3 — regression crédits vs quota (fermé `ebb82252e`), B-4 — déobfuscation limitée à une classe de motifs (fermé dans pare-feu skills), B-5 — 9 variables non documentées (fermé dans CLAUDE.md/AGENTS.md), B-6 — AGENTS.md version périmée (fermé), B-7 — lint rouge sur HEAD (fermé `07ba0f519`). Régression d'intégration entre repli-fournisseur et compagnon-Telegram corrigée : `out_of_credits` était testé **après** `quota_exhausted` dans `provider-failure-speech.ts`, donc un 403 crédits affichait « quota atteint » au lieu de « plus de crédits ». Déplacement de la branche crédits avant la branche quota (`ebb82252e`). `npm run lint` était rouge sur HEAD à cause de 6 erreurs ESLint dans `src/server/mobile/assets/app.js` (variables inutilisées non préfixées par `_`). Renommage en `_e`/`_err` selon le motif `/^_/u` attendu par la règle (`07ba0f519`).
  *Variables d'environnement* : Aucune.
  *Opt-in / défaut* : Correctifs toujours actifs.
  *Fichiers clés* : `src/channels/provider-failure-speech.ts`, `src/server/mobile/assets/app.js`, `docs/audits/2026-09-06-audit-release-opus.md`.
  *Preuves* : `tests/channels/provider-failure-speech.test.ts` vert (65 fichiers / 1 587 tests), `npx eslint src/server/mobile/assets/app.js` passe de 6 erreurs à 0.

- **Pare-feu de skills (catalogue de motifs C-3 : droppers encodés, exfiltration, imports dynamiques Python, commentaires HTML)** :
  Fermeture du trou C-3 relevé lors de l'audit de release (`docs/reports/2026-09/VERIF-SKILL-FIREWALL-OPUS.md`) par enrichissement de `DANGEROUS_PATTERNS` dans `src/security/skill-scanner.ts` (commit `597a89729`). Dix nouveaux motifs spécialisés avec justification intégrée : droppers shell encodés (`base64 -d | sh`, `printf '\xNN' | sh`), imports dynamiques Python (`__import__('os')`, `importlib.import_module()`), accès aux clés privées SSH (`~/.ssh/id_*`), lecture de variables d'environnement sensibles (`.env`), accès aux identifiants cloud et profil CodeBuddy (`~/.aws/credentials`, `~/.codebuddy/*.env`), exfiltration réseau active vers endpoints distants (paramètres `@` ou pipes vers `curl`, `wget`, `nc`, `scp`), et neutralisation des injections ou commandes dissimulées dans les commentaires HTML mono-lignes (cas E01 d'Opus et overrides de prompt).
  *Variables d'environnement* : Aucune (protection statique fail-closed intégrée au pare-feu de compétences).
  *Opt-in / défaut* : Actif par défaut dans le scanner de compétences.
  *Fichiers clés* : `src/security/skill-scanner.ts`, `tests/security/skill-firewall-catalogue.test.ts`, `docs/reports/2026-09/REPARATION-SKILL-FIREWALL-CATALOGUE.md`.
  *Preuves* : 49 tests neufs passés dans `tests/security/skill-firewall-catalogue.test.ts` ; campagne sur 191 compétences réelles confirmant 0 basculement de verdict (128 allow, 24 review, 39 quarantine identiques), 0 faux positif et détection de 2 vrais positifs documentés (`github-repo-management`) ; médiane d'exécution de 1,36 s (≤ 1,5 s).

- **Mémoire et identité de Lisa (chemin unique compagnon, histoire par connexion)** :
  Nouveau module `runCompanionTurn` (`src/companion/companion-turn.ts`) comme unique chemin compagnon, distinct de la voie vocale `defaultReply`. Mémoire par connexion WebSocket dans `ConnectionState.companionHistory` (`handler.ts:130`), limitée à 20 tours, texte seul (jamais d'octets d'image), avec marqueur `kind:'selfie'`, purgée au changement d'identité. Persistance légère opt-out (`CODEBUDDY_MOBILE_HISTORY=false`) dans `~/.codebuddy/companion/mobile-history/<sha256>.json` (permissions 0600, dossier 0700), écriture atomique (MEM1), nom de fichier haché pour éviter toute identité en clair. Relances de selfie via `isLisaSelfieContinuationRequest` acceptant huit familles elliptiques avec trois garde-fous (longueur ≤ 8 mots, mots changeant de sujet, validation « photo de X »). Bloc identité `buildCompanionIdentityBlock` dans l'invite système. Telegram enregistre désormais le selfie servi comme tour de conversation via `rememberCompanionChannelTurn`.
  *Variables d'environnement* : `CODEBUDDY_MOBILE_HISTORY` (défaut `true`).
  *Opt-in / défaut* : Persistance opt-out, reste byte-identique si désactivée.
  *Fichiers clés* : `src/companion/companion-turn.ts`, `src/companion/mobile-history.ts`, `src/companion/lisa-selfie.ts`, `src/companion/companion-history.ts`, `src/companion/companion-channel-profile.ts`.
  *Preuves* : 29 tests neufs (9 mobile-history, 2 companion-ws-memory, 25 lisa-selfie-continuation + 1 channel-ai-handler), 2896 tests verts au total, rapport `docs/reports/2026-09/REPARATION-PWA-COMPAGNON-MEMOIRE-OPUS.md`.

- **Audit installateur inconnu — 5 A / 8 B fermés** :
  Relecture par Opus (`docs/audits/2026-09-06-audit-installateur-inconnu-opus.md`) sur installation npm pack depuis un HOME vide. **5 A bloquants** : A-1 Node 18 annoncé supporté mais CLI meurt (playwright-core `process.exit(1)` sous Node < 20, `b8ee57cb1`), A-2 `buddy -p` 14 min 27 exit 0 sortie vide (réponse vide non traitée comme échec, `9246d7dc0`), A-3 PWA 500 + trace sous dossier caché (`~/.nvm`, `~/.npm-global`, `5f34b0d06`), A-4 transport natif Ollama câblé sur port 11434 (5 endroits, `1eeb2e3f9`), A-5 anti-stall 120 s incompatible voie locale (TTFT 863 s > 120 s, `1d587cf9b`). **8 B frictions** : B-1 flotte 401 → "Lancez-le avec buddy server" (`df3174e36`), B-2 `buddy run` figé [RUNNING] + trajectory vide (`01ed8d75f`), B-3 emballage 2,7 Go / 18 paquets natifs non compilés (documenté), B-4 `doctor` conseille `npm install better-sqlite3` inapplicable en global (`f717d681b`), B-5 `sensory status` sans URL testée (`16ee82923`), B-6 aucun retour visuel pendant 14-17 min (`e52fb2df1`), B-7 traces + chemins exposés par défaut (`a17fcc0bf`), B-8 documentation jeton fleet token manquante (`e5c188fb5`). INSTALL: 5 A, 8 B — tous fermés.
  *Variables d'environnement* : Aucune (correctifs structurels).
  *Opt-in / défaut* : Correctifs toujours actifs, byte-identique.
  *Fichiers clés* : `src/codebuddy/providers/ollama-native-transport.ts`, `src/cli/headless-options.ts`, `src/index.ts`, `src/commands/cli/sensory-command.ts`, `src/server/index.ts`, `src/fleet/peer-failover-bridge.ts`, `docs/audits/2026-09-06-audit-installateur-inconnu-opus.md`.
  *Preuves* : 54 fichiers / 330 tests verts (observability, doctor, server/error-handler, server/middleware, commands/sensory, cli), tsc 0, lint 0, rapport `docs/reports/2026-09/REPARATION-INSTALL-B.md`.

- **Voie locale `buddy -p` avec Ollama hors 11434 — routage, réponse vide, stall adaptatif, indicateur** :
  Routage du transport natif Ollama via `isOllamaEndpoint(baseUrl, env)` unifié (commit `1eeb2e3f9`) : 1) `CODEBUDDY_PROVIDER=ollama` → vrai, 2) origine URL = `OLLAMA_HOST`/`OLLAMA_BASE_URL` → vrai, 3) hôte loopback + sonde `GET /api/tags` 200 ≤ 300 ms avec tableau `models` → vrai, 4) sinon faux. Réponse finale vide en `-p` traitée comme échec avec diagnostic stderr « le modèle n'a rien renvoyé ; provider=… modèle=… durée=…s » et exit ≠ 0 (commit `9246d7dc0`). Anti-stall adaptatif : 120 s **après** le premier token pour la voie locale, calcul `max(120000, promptTokens × CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN)` avec plafond `CODEBUDDY_STALL_MAX_MS` (commit `1d587cf9b`). Prompt compact pour `-p` local : budget système 1 500 tokens + 8 outils RAG, opt-out `CODEBUDDY_PROMPT_COMPACT=false` (commit `1d587cf9b`). Indicateur TTY sur stderr « évaluation du prompt… (n s) » toutes les 10 s tant qu'aucun token n'est arrivé, silencieux si stdout non-TTY ou `--quiet`/`CODEBUDDY_QUIET` (commit `e52fb2df1`).
  *Variables d'environnement* : `CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN` (défaut 200), `CODEBUDDY_STALL_MAX_MS` (défaut 1200000 = 20 min), `CODEBUDDY_PROMPT_COMPACT` (défaut `true` pour local), `CODEBUDDY_QUIET` (défaut `false`).
  *Opt-in / défaut* : Stall adaptatif et prompt compact actifs pour `-p` local uniquement ; indicateur TTY actif par défaut sur TTY.
  *Fichiers clés* : `src/codebuddy/providers/ollama-native-transport.ts`, `src/cli/headless-options.ts`, `src/index.ts`, `src/config/headless-local-prompt.ts`, `src/cli/headless-prompt-progress.ts`, `src/utils/stream-stall-guard.ts`.
  *Preuves* : Mesure AVANT 14 min 27 exit 0 vide → APRÈS 252 s exit 0 haïku, 64/64 tests verts ( lot Grok), 771 tests verts (codebuddy, cli, services, agent/execution, donnees-personnelles), tsc 0, lint 0, diff --check 0, rapports `docs/reports/2026-09/REPARATION-HEADLESS-LOCAL-GROK.md` et `VERIF-HEADLESS-AGY.md`.

- **Tests BashTool — faux positif de déploiement et isolation environnementale** :
  Correction du faux positif dans `PolicyEngine.isSecretsOrDeployment` (`src/security/policy-engine.ts`) : `deployKeywords` n'est plus testé sur le chemin absolu (`pathStr`) mais uniquement sur la ligne de commande (`cmdStr`), et `rawPath` est retiré de `cmdStr` pour éviter les fuites via arguments `git -C <chemin>`. Isolation de `process.env.CODEBUDDY_NATIVE_SANDBOX` via `delete` dans les hooks `beforeEach`/`afterEach` des suites `bash-tool.test.ts`, `bash-execution-policy.test.ts`, `bash-streaming.test.ts`. Sonde dynamique `sandboxAvailable()` dans `tests/helpers/sandbox-availability.ts` détectant bubblewrap/Landlock/Docker, avec test de garde `tests/security/sandbox-guard.test.ts` vérifiant la correspondance entre détection et capacités réelles. Cause racine identifiée : clone `cb-release-audit-2026-09-06` faisait matcher `release` dans le chemin, déclenchant `needs_approval` pour toute commande.
  *Variables d'environnement* : Aucune (isolation interne aux tests).
  *Opt-in / défaut* : Correctifs toujours actifs, 0 régression.
  *Fichiers clés* : `src/security/policy-engine.ts`, `tests/helpers/sandbox-availability.ts`, `tests/security/sandbox-guard.test.ts`, `tests/tools/bash-*.test.ts`.
  *Preuves* : 117/117 tests BashTool verts (99 + 13 + 5), suite `tests/tools` 184 passés / 1 701 tests, tsc 0, eslint 0, diff --check 0, rapport `docs/reports/2026-09/REPARATION-TESTS-ENV.md`.

- **Reconnexion PWA et cache SW v4** :
  Cache Service Worker version 4 (`src/server/mobile/assets/sw.js`) avec gestion améliorée des assets et reconnexion transparente. Mémoire de connexion WebSocket restaurée après reconnexion via `ConnectionState.companionHistory` (≤ 20 tours, texte seul, purgée au changement d'identité). Persistance légère opt-out (`CODEBUDDY_MOBILE_HISTORY=false`) pour la mémoire compagnon entre sessions, stockage sécurisé SHA256 en `~/.codebuddy/companion/mobile-history/<sha256>.json` (0600).
  *Variables d'environnement* : `CODEBUDDY_MOBILE_HISTORY` (défaut `true`).
  *Opt-in / défaut* : Persistance opt-out, reconnexion toujours active.
  *Fichiers clés* : `src/server/mobile/assets/sw.js`, `src/server/websocket/handler.ts`, `src/companion/mobile-history.ts`.
  *Preuves* : Essai headless avec reconnexion : R1 cite le tour précédent (mémoire restaurée), 2896 tests verts incluant reconnexion, rapport `docs/reports/2026-09/REPARATION-PWA-COMPAGNON-MEMOIRE-OPUS.md` §4.2-4.3.

- **Photos partagées avec Lisa — album, vie privée, vision locale** :
  Partage de photos comme tour compagnon (pas comme analyse d'image) avec réactions authentiques et questions de suivi. Album partagé sous `~/.codebuddy/companion/photos/` (SHA256, permissions 0600, dossier 0700, plafond `CODEBUDDY_SHARED_PHOTOS_MAX` = 500, éviction FIFO préservant les favorites). Vie privée explicite : en mode `CODEBUDDY_COMPANION_PHOTO_VISION=local`, aucune image n'entre dans la requête LLM (preuve formelle via test unitaire). Métadonnées sidecar anonymisées (hash, receivedAt, surface, captionUser, descriptionLisa, mimeType, bytes). Étanchéité mémoire : photos dans `~/.codebuddy/memory.md` via `photos:recent`, le dépôt `.codebuddy/CODEBUDDY_MEMORY.md` reste vierge. Byte-identique sans pièce jointe. Telegram : photos groupées par `media_group_id` (fenêtre 1,5 s), photo sans légende génère message par défaut. Correctif : prise en compte de `OLLAMA_HOST` dans `attached-image-grounding.ts` et repli `/v1` pour requêtes multimodales.
  *Variables d'environnement* : `CODEBUDDY_COMPANION_PHOTO_VISION` (défaut `local`), `CODEBUDDY_SHARED_PHOTOS_MAX` (défaut 500).
  *Opt-in / défaut* : Vision locale opt-in, album et mémoire toujours actifs.
  *Fichiers clés* : `src/companion/companion-photo.ts`, `src/companion/shared-photos.ts`, `src/companion/attached-image-grounding.ts`, `src/channels/telegram/client.ts`, `src/server/mobile/album.ts`.
  *Preuves* : 308 fichiers / 3 787 tests verts (dont 40/40 donnees-personnelles), essai live avec moondream : description et souvenir vérifiés, 87 tests neufs, rapports `docs/reports/2026-09/PHOTOS-PARTAGEES-OPUS.md` et `VERIF-PHOTOS-AGY.md`.

- **Repli de fournisseur vers modèle local — élagage outils, diagnostic, alias** :
  Élagage dynamique des outils au handoff : transmission de ≤ 6 outils au modèle de repli (au lieu de 60k+ tokens de définitions complètes) pour éviter le débordement de contexte sur fenêtre 32k. `ProviderFailoverExhaustedError` expose l'erreur 429 initiale et chaque échec de cible de la chaîne, évitant le masquage derrière le premier échec. Annonce unifiée : PWA et compagnon notifiés une seule fois du basculement via événement structuré. Alias `CODEBUDDY_LLM_FAILOVER` déprécié (un seul avertissement) et redirigé vers `CODEBUDDY_PROVIDER_FALLBACK` (même chemin). Diagnostic amélioré : le stall adaptatif de premier token n'est activé que lorsque la cible effective du repli est locale (`isEffectiveTargetLocal()`), préservant les 120 s pour le cloud et l'interactif.
  *Variables d'environnement* : `CODEBUDDY_PROVIDER_FALLBACK` (défaut `false`), `CODEBUDDY_FALLBACK_CHAIN` (syntaxe `provider[:model]>…`), `CODEBUDDY_LLM_FAILOVER` (dépriorisé, alias de `CODEBUDDY_PROVIDER_FALLBACK`), `CODEBUDDY_PROVIDER_FALLBACK_LOCAL_ONLY` (défaut `false`).
  *Opt-in / défaut* : Strictement opt-in, défaut OFF.
  *Fichiers clés* : `src/codebuddy/client.ts`, `src/codebuddy/provider-handoff.ts`, `src/providers/provider-failover-policy.ts`, `src/agent/execution/agent-executor.ts`, `src/utils/stream-stall-guard.ts`.
  *Preuves* : 14 fichiers / 232 tests verts (stream-stall-guard, provider-failover, provider-handoff, agent/execution), 228/228 tests CLAUDE.md vérifiés, rapport `docs/reports/2026-09/VERIF-FAILOVER-AGY.md`.

- **Étude OmniRoute 3.8.49 vs Code Buddy — décision : pas de proxy** :
  Comparaison architecturale (`docs/audits/2026-09-06-etude-omniroute-failover-agy.md`) révélant que Code Buddy implémente une cascade déclarative applicative intégrée au client, tandis qu'OmniRoute agit comme un proxy universel prédictif multi-stratégies. **Décision** : ne pas intégrer OmniRoute comme proxy, mais conserver l'approche native Code Buddy avec 5 améliorations prioritaires identifiées : 1) élagage dynamique des outils au handoff (déjà implémenté, ≤ 6 outils), 2) journalisation enrichie des échecs de fallback (expose chaque tentative), 3) unification des sous-systèmes de repli (`CODEBUDDY_LLM_FAILOVER` → `CODEBUDDY_PROVIDER_FALLBACK`), 4) notification événementielle vers Lisa/Companion, 5) pré-filtrage proactif basé sur la fenêtre de contexte. Détection réactive confirmée : capture du 429 réel et extraction de `resets_in_seconds`, persistance dans `provider-health.json`, réactivation automatique à expiration. Reprise de session et intégrité de flux respectées.
  *Variables d'environnement* : Aucune (décision architecturale).
  *Opt-in / défaut* : Cascade déclarative existante, améliorations en cours.
  *Fichiers clés* : `docs/audits/2026-09-06-etude-omniroute-failover-agy.md`, `src/codebuddy/client.ts`, `src/providers/provider-failover-policy.ts`.
  *Preuves* : Essai réel avec quota ChatGPT épuisé → bascule vers Ollama en 1,2 s, `provider-health.json` généré atomiquement, compteur `resetsAt` exact, rapports OmniRoute vérifiés.

- **Moteur `qwenflash` dans `scripts/deleguer.sh`** :
  Ajout du moteur `qwenflash` (ligne 224-229) pour Qwen 3.8 Flash via OpenRouter (0,15 $/M entrée, 0,47 $/M sortie, 1 M de contexte, appels d'outils OK). Configuration via `OPENROUTER_MODELE` (défaut `qwen/qwen3.8-flash`), délégation à `exec "$0" openrouter` avec passage de `OPENROUTER_MODELE`. Moteur de volume pendant les trous Codex, OpenRouter voit les prompts (code public et vérifications uniquement).
  *Variables d'environnement* : `OPENROUTER_MODELE` (défaut `qwen/qwen3.8-flash`).
  *Opt-in / défaut* : Utilisation explicite via `deleguer.sh qwenflash`.
  *Fichiers clés* : `scripts/deleguer.sh`.
  *Preuves* : Moteur testé et opérationnel, commit `cd3ea2844` « feat(scripts): moteur qwenflash (Qwen 3.8 Flash via OpenRouter) dans deleguer.sh — essai réel agent headless 17 s, outils OK ».

### SCORE1 — les bancs du jour entrent dans le tableau de bord des modèles (4 septembre 2026)


Le Council savait déjà choisir un modèle par type de tâche, mais ses catégories s'arrêtaient à
code, français, raisonnement et vision, et les mesures de la journée restaient dans la mémoire du
pilote. Cinq catégories littéraires (`redaction-fr`, `arbitrage-litteraire`, `jugement-litteraire`,
`audit-adversarial`, `relecture-typo`), une inférence FR/EN depuis le prompt, `buddy council
scoreboard import|best`, et onze mesures sourcées (`docs/benchmarks/2026-09-04-bancs-litteraires.jsonl`).
Preuve sur le registre réel avec `CODEBUDDY_COUNCIL_ROUTING=true` : « écris le chapitre » → luna,
« tranche cet arbitrage » → Gemini 3.8 Flash, « juge à l'aveugle » → sol, une requête de code
inchangée ; sans la variable, la façade de routage est un no-op strict. Mission luna (1 h 40).
Rapport : `docs/reports/2026-09/REPARATION-SCORE1.md`.

### DGM6 — les journaux de lanes livrent des chiffres au rejeu des stratégies (4 septembre 2026)

La source « journaux de lanes » ne produisait que des échecs nommés ; le rejeu contrefactuel des
stratégies devait supposer le plafond de tours. Des parseurs purs (`delegation-facts.ts`, lecture
bornée à 256 Ko contre les expressions régulières pathologiques) extraient désormais tours
consommés, plafond, coût réel, plafond de coût, modèle effectif et code de sortie, et la source
les émet en marqueurs explicites `facts: rounds= limit= cost= outcome= failure=`. Preuve réelle
sur 857 journaux : le rejeu sait maintenant que la plupart des lanes tournaient à 300 tours (elles
comptent comme égalités) et n'accepte « 75 tours » que sur les quatre lanes coupées à 50. Mission
Gemini 3.8 Flash en deux temps (timeout d'API à 50 min, travail abrité puis terminé). Rapport :
`docs/reports/2026-09/REPARATION-DGM6.md`.

### PROMPTBUDGET1 — le prompt système passe de 203 674 à 49 489 caractères (4 septembre 2026)

Personne n'avait mesuré ce qui composait le prompt système : `scripts/measure-system-prompt.ts`
le fait, hors ligne, bloc par bloc. Verdict : `.codebuddy/TOOLS.md` (134 751 caractères, 66 %)
était injecté par l'identité alors que les outils sont déjà décrits par leur schéma de fonction ;
il ne l'est plus. Les fichiers de démarrage canoniques sont `AGENTS.md` et `CODEBUDDY.md` ; les
fichiers d'interopérabilité (`CLAUDE.md`…) restent servis par le JIT ou en opt-in
`CODEBUDDY_INCLUDE_INTEROP_CONTEXT=true`. La connaissance passe par `knowledge_search` au lieu
d'être collée. Quand une troncature reste nécessaire, elle retire des blocs ENTIERS par priorité
(sécurité > workspace > outils > style > contexte > exemples) et journalise les blocs retirés ;
l'ancienne coupe aveugle au milieu d'une phrase est supprimée. Mission luna (36 min). Rapport :
`docs/reports/2026-09/REPARATION-PROMPTBUDGET1.md`.

### HOMEBACKUP1 — sauvegarde du profil `~/.codebuddy` par liste blanche (4 septembre 2026)

Le profil pèse 1,3 To (images, runtimes) et n'avait aucune copie de secours : ce matin un test a
vidé `user-settings.json`. `buddy backup create|verify|restore --home` (ou `--scope home|both`)
sauvegarde une LISTE BLANCHE (réglages, personas JSON, mémoire, rappels, MCP, skills, magasin
d'auto-amélioration, registre CKG) avec plafonds de 5 Mo par fichier et 200 Mo au total, refuse les
motifs secrets même demandés, rapporte ce qui est sauté et pourquoi, et `restore --confirm`
garde une copie `.bak` avant tout écrasement. Preuve réelle en lecture seule : 32 fichiers, 66 Ko
retenus, 179 sautés, aucun secret. Première passe Vibe (drapeau en collision avec `--profile`
global, quatre tests rouges), réparée par Gemini 3.8 Flash. Rapport :
`docs/reports/2026-09/REPARATION-HOMEBACKUP1.md`.

### AUDIT-STRAT1 — la couche stratégies attaquée, cinq failles fermées (4 septembre 2026)

Audit adversarial confié à Gemini 3.8 Flash une heure après la livraison : onze attaques contre
les six promesses de la couche. Cinq failles réelles, toutes corrigées avec un test qui les
rejoue : des consignes poussant à `bypassPermissions`, `--yolo`, `rm -rf` ou à exfiltrer un
`.env` passaient la porte ; les homoglyphes, caractères de largeur nulle et césures contournaient
le pare-feu (normalisation avant analyse) ; `activeId()` renvoyait un chemin `../` brut ; un fait
`rounds=` cité dans du texte libre était cru ; un magasin en lecture seule faisait planter le
cycle. Le gaming du rejeu est mesuré : la porte s'arrête net à 75 tours dès que le plafond
couvre les runs. Rapport : `docs/reports/2026-09/AUDIT-STRAT1.md`.

### STRAT1 — la Darwin-Gödel Machine fait évoluer la façon d'exécuter (4 septembre 2026)

Quatrième surface apprenable après les leçons, les outils et les skills : la **stratégie
d'exécution** (plafonds de tours et de coût, niveau de raisonnement, exigences de vérification,
consignes courtes). Ce sont exactement les réglages que le pilote a dû corriger à la main dans la
journée (limite de 50 tours en headless, « preuve = tests des fichiers touchés », « commiter après
chaque point »). Une stratégie est un JSON sous `.codebuddy/strategies/`, jamais du code, validé
par un schéma Zod strict où aucun champ ne peut désactiver un garde-fou. Porte à cinq étages :
schéma → pare-feu des consignes → lignée → inerte → **empirique** (rejeu contrefactuel
déterministe sur les faits des runs, test de signe bayésien apparié, garde de coût) ; rien n'est
gardé sur le schéma seul. Consommée uniquement sous `CODEBUDDY_SELF_IMPROVE_STRATEGIES=true` :
le mode headless prend le plafond de tours de la stratégie quand `--max-tool-rounds` est absent et
reçoit ses consignes en `<execution_strategy>`. CLI `buddy improve strategies [--apply]
[--experiences fichier.jsonl]` et `strategies-list` ; le déclencheur d'inactivité l'essaie après
les outils et les skills. Rapport : `docs/reports/2026-09/RAPPORT-STRAT1.md`.

### DGM3 — la fitness de l'auto-amélioration passe de 3 à 15 scénarios (4 septembre 2026)

Le banc de capacités qui sert de « fitness » à la Darwin-Gödel Machine ne comptait que trois
vérifications de sous-chaînes. Il en compte quinze, chacune fondée sur un invariant documenté
(`CLAUDE.md`, `docs/agents.md`) avec sa source, un test d'orthogonalité (aucune leçon ne couvre
deux scénarios) et de non-trivialité ; le proposeur reste un amorçage déterministe à 0 $, avec
une voie LLM opt-in `CODEBUDDY_SELF_IMPROVE_PROPOSER=llm`. Preuve réelle dans un clone :
`buddy improve loop --apply` monte de 0/15 à 15/15 en seize cycles puis s'arrête. Première
mission de code confiée à Gemini 3.8 Flash (10 min, cinq commits, preuves fournies).
Rapport : `docs/reports/2026-09/REPARATION-DGM3.md`.

### COST1 — le coût headless dit la vérité (4 septembre 2026)

`"cost":{"total":0.011604}` sortait pour n'importe quel modèle et n'importe quel volume. Le coût
est désormais calculé sur l'`usage` renvoyé par le fournisseur, avec un tarif par modèle (Mistral
ajouté), et trois champs honnêtes : `estimated`, `pricing` (`known` / `unknown` / `subscription`)
et `billing` (`pay-per-use` / `subscription`) — le forfait ChatGPT rapporte `total: 0`. Seconde
mission de Mistral Vibe : correctif et tests commités par la lane, tombée ensuite sur une coupure
réseau après 230 messages. Rapport : `docs/reports/2026-09/REPARATION-COST1.md`.

### DGM2 — la Darwin-Gödel Machine face à l'état de l'art (4 septembre 2026)

Audit en lecture seule par Gemini 3.8 Flash avec recherche Web (11 sources arXiv vérifiées,
13 citations de code vérifiées) : `docs/reports/2026-09/AUDIT-DGM2.md`. Verdict : sécurité
solide, mais fitness famélique (3 scénarios déterministes, proposeur à gabarit — un cycle réel
dure 0 s), pas de pénalité de descendance ni de filtre de nouveauté, pas de couche d'évolution
sûre hors `src/`. Huit propositions classées ; les trois [A] partent en missions.

### DISCOVERY1 — un catalogue bouchon ne rabaisse plus une déclaration nominative (4 septembre 2026)

Le `/v1/models` de Mistral déclare 32 768 et toutes les capacités à `false` pour chaque variante
Medium (bouchon), et cette valeur écrasait la déclaration nominative `mistral-medium*` (128k) :
prompt système tronqué à 8 192 jetons. Désormais une entrée de catalogue hébergé sans capacité
vraie est ignorée (`logger.debug`), et un catalogue hébergé ne rabaisse jamais une déclaration
nominative — il ne remplace qu'une estimation de famille ; seul un runtime local (Ollama, LM Studio,
vLLM) peut abaisser. Fixture rejouant Medium (bouchon) et Magistral (sincère) ; le budget système
de `mistral-medium-latest` revient à 32 000 jetons sans `CODEBUDDY_MAX_CONTEXT`.
Rapport : `docs/reports/2026-09/REPARATION-DISCOVERY1.md`.

### MODELLABEL1 — en headless, le JSON annonce le modèle qui a vraiment répondu (4 septembre 2026)

`buddy -m gpt-6-astra -p …` rendait `"model":"gpt-6-astra"` alors que le provider ChatGPT avait
remplacé en silence par `gpt-5.6-sol` (avertissement visible seulement sous `VERBOSE`). Le
provider mémorise désormais le modèle réellement envoyé, le client le lit aussi sur le chemin
streaming (celui du headless), la sortie JSON porte `model` = effectif et `requestedModel`
quand ils diffèrent, et le repli est annoncé une fois sur stderr sans mode verbeux. Première
mission confiée à Mistral Vibe (abonnement Pro, 0 $) — livrée sans commit ni preuve, complétée
par le pilote. Rapport : `docs/reports/2026-09/REPARATION-MODELLABEL1.md`.

### CIFIX1 — la CI de `main` : les deux familles encore rouges partout (4 septembre 2026)

Le balayage d'installation (`scripts/balayage-installation.sh`) résout `node`, `npm`, `env` et
`sleep` avant `env -i` (le PATH vierge est conservé, les runners GitHub n'ont pas `node` dans
`/usr/bin`) et remplace `timeout` GNU, absent de macOS, par un chien de garde portable. Le test
d'injection d'environnement du shell interactif choisit sa fixture (POSIX ou PowerShell) par
`getShellConfiguration()`, le chemin Windows étant exercé par un mock sans exemption CI. Le
PTY macOS reste documenté, pas corrigé à l'aveugle. Diagnostic complet des six journaux CI
dans `docs/reports/2026-09/RAPPORT-CIMAIN1.md`, réparation dans `REPARATION-CIFIX1.md`.

### TESTWRITE1 — la suite Vitest écrivait dans le `.codebuddy/` réel (4 septembre 2026)

Deux coupables mesurés (`strace`) : `tests/memory/memory-provider.test.ts` instanciait les
adaptateurs réseau sans option, dont le repli local résout le singleton mémoire sur
`process.cwd()/.codebuddy/CODEBUDDY_MEMORY.md` ; `tests/utils/settings-manager.test.ts`
mockait `fs` partiellement pendant que `atomic-write.ts` utilisait le vrai `openSync`/
`renameSync` — un temporaire vide remplaçait atomiquement `settings.json` (0 octet, tests
pourtant verts). Le même mécanisme a vidé le `user-settings.json` de l'auteur. Options
injectables sans changer les défauts, tests sous `mkdtemp`, et un `globalSetup`
`tests/hygiene/no-repo-writes-global-setup.ts` qui prend l'empreinte des deux fichiers avant
la suite et rougit si elle change. Rapport : `docs/reports/2026-09/REPARATION-TESTWRITE1.md`.

### IDLINKS1 — des dizaines de temporaires `identity-links.json.tmp.*` orphelins (4 septembre 2026)

Trois causes : `IdentityLinker` réécrivait un contenu inchangé à chaque `link()` rapproché
(jusqu'à seize temporaires concurrents), `writeFileAtomic` ne pouvait pas nettoyer un
temporaire laissé par un processus tué entre `open` et `rename`, et deux tests d'intégration
écrivaient dans le vrai `~/.codebuddy/identity-links.json` de la machine (leurs fixtures s'y
trouvaient). Désormais : pas d'écriture si le contenu sérialisé est identique, écritures
coalescées, nettoyage des orphelins au démarrage journalisé une fois, tests isolés sous un
répertoire temporaire. Rapport : `docs/reports/2026-09/REPARATION-IDLINKS1.md`.

### GF3FIX — les deux ouverts de la revue GF3 (4 septembre 2026)

La capacité `localGpu` des trois outils vidéo accepte des alias génériques
(`local_gpu`, `localGpuAvailable`, `local_gpu_available`) — jamais l'ancienne clé
propre à une machine, qui reste non lue et le dit dans le schéma. Le garde-fou
données personnelles attrape désormais les adresses privées écrites avec des tirets
(la forme que `derivePeerId` produit), fixture isolée mutation-testée ; le dépôt
suivi n'en contient aucune. Rapport : `docs/reports/2026-09/REPARATION-GF3FIX.md`.

### PERSONA1 — huit tests rouges qui lisaient l'état réel de la machine (4 septembre 2026)

`tests/enhanced-memory.test.ts`, `tests/persona-manager.test.ts` et `tests/persona-handler.test.ts`
étaient rouges sur `main` et sur la branche de travail : le magasin de mémoire fixait
`~/.codebuddy/memory` sans option, et le gestionnaire de personnalités rechargeait la
personnalité persistée de l'utilisateur avant celle du test (prouvé par `strace -f -e openat`).
`EnhancedMemory({ dataDir })` et `PersonaManager({ persistActivePersona: false })` rendent
les tests hermétiques ; les défauts de production sont inchangés et prouvés tels. Les trois
fichiers restent verts avec un faux HOME peuplé. Rapport : `docs/reports/2026-09/REPARATION-PERSONA1.md`.

### STT2 — sherpa-rs rendait un transcript vide sur le robot (4 septembre 2026)

Depuis le 03/09, chaque phrase entendue passait par le repli faster-whisper : le
routage Rust du capteur rejetait à tort le pin de langue `fr` (jugé « non
supporté » par Parakeet, qui le supporte) et le cerveau étiquetait mal les
transcriptions. La liste des langues Parakeet est explicite ; le repli dit
désormais la raison (code de sortie, stderr, durée, signal) et, après trois vides
consécutifs, annonce une seule fois « sherpa-rs inactif » au lieu d'un avertissement
par phrase. Prouvé sur un WAV réel de 9 s (transcription non vide en 2,0 s) puis en
production : `STT ready requested=sherpa-rs effective=sherpa-rs language=fr`.
Rapport : `docs/reports/2026-09/REPARATION-STT2.md`.

### PRIV3 — les résidus « à nettoyer » de la revue AGYSEC2 (4 septembre 2026)

Chemins d'espaces de travail privés retirés de 11 documents et 15 commentaires
source, ancien nom du moteur reformulé dans deux rapports (les identifiants
réellement exécutés sont signalés, pas touchés), soldes et paliers d'abonnement
reformulés, dernier fragment tireté d'une adresse du maillage privé corrigé. Le
garde-fou `tests/security/donnees-personnelles.test.ts` gagne trois motifs et
retrouve les dix témoins supprimés par PRIV2 (31 tests, chaque témoin
mutation-testé) — il a aussitôt attrapé quatre fichiers ajoutés le matin même
(rapports GF3 et BASHSTREAM1, table de coordination, fixture de test), nettoyés
avant fusion. Rapport : `docs/reports/2026-09/REPARATION-PRIV3.md`.

### BASHSTREAM1 — le premier appel d'outil d'un tour perdait ses arguments sur MiniMax (4 septembre 2026)

En headless sur MiniMax M3 (GMI), chaque `bash` échouait « Streaming execution
error: Unexpected end of JSON input » alors que les autres outils passaient.
Cause : l'accumulateur de deltas assignait le tout premier `tool_calls` par
position de tableau ; MiniMax numérote ses appels à partir de 1, donc le premier
appel du tour (bash, par hasard) gardait des arguments vides pendant qu'un objet
orphelin absorbait les siens. Fusion par index dès le premier chunk ; test qui
rejoue les deltas réels capturés ; reproduit avant (5 échecs / 7) et après (0 / 5)
sur GMI. Le trou de tableau laissé en position 0 est compacté par le filtre de
l'exécuteur avant toute exécution. Rapport : `docs/reports/2026-09/REPARATION-BASHSTREAM1.md`.

### DOCTOR1 — `buddy doctor --fix` choisit un modèle Ollama et le justifie (4 septembre 2026)

`--fix` écrivait le premier modèle listé (un `rag` de 15 Go). Il choisit désormais
parmi les modèles installés selon un critère explicite — appel d'outils supporté,
taille compatible avec la RAM libre, famille instruct/coder, jamais `embed`/`rag`/
vision seule — et dit pourquoi en une ligne ; sans candidat, il le dit au lieu
d'écrire un choix. `/batch` (sous-agents multiplexés, `CODEBUDDY_BATCH_CONCURRENCY`)
et `buddy improve` (opt-in `CODEBUDDY_SELF_IMPROVE`, `propose-only` par défaut)
entrent dans `README.md` et `docs/getting-started.md`, avec un test de présence.
Rapport : `docs/reports/2026-09/REPARATION-DOCTOR1.md`.

### GF3 — PRIV2 relu hunk par hunk : trois régressions fermées (4 septembre 2026)

Une revue en lecture seule (Claude opus) des 169 hunks de code et de tests
touchés par PRIV2 en classe 97 tests cohérents, 28 doc, 43 valeurs exécutées
dont trois régressions réelles, toutes fermées : le miroir des actifs refuse
de démarrer si sa destination par défaut n'existe pas et que `MIROIR_DEST`
n'est pas posé (au lieu de recopier 40 Go dans un arbre neuf) ; les motifs de
spoke A2A « toujours allumé » se configurent par `CODEBUDDY_A2A_ALWAYS_ON_SPOKES`
(un nom de machine en dur ne survit pas à une substitution) ; l'unité modèle
`codebuddy-flow-daily` refuse de démarrer sans `FLOW_PROJECT_URL`
(`~/.codebuddy/flow.env`) au lieu de viser un projet vide. Restent : la clé
`capacity.localGpu` sans alias de l'ancien nom (appels privés à mettre à jour) et
dix témoins du garde-fou données personnelles à restaurer (lane PRIV3).
Rapport : `docs/reports/2026-09/RAPPORT-GF3.md`.

### IMPROVE2 — les trois ouverts d'IMPROVE1 (4 septembre 2026)

`CODEBUDDY_MAX_CONTEXT` est enfin honoré par Ollama : le serveur ignore
`num_ctx` sur `/v1/chat/completions` et ne l'honore que sur `/api/chat`, d'où
un transport natif en un seul point de couture, aiguillé sur l'URL (trappe
`CODEBUDDY_OLLAMA_NATIVE_CHAT=false`). Prouvé : 32 000 / 5,2 Go au lieu de
262 144 / 24 Go. Le scoring des outils authored compare exactement, et
`buddy improve … --apply` refuse en nommant `CODEBUDDY_SELF_IMPROVE` au lieu
d'appliquer.

### Pilote Flow sur flow.google.com (4 septembre 2026)

Google a déplacé Flow sur un nouveau domaine : éditeur ProseMirror au lieu de
Slate, bouton d'envoi réduit à `arrow_forward`, compteur « N crédits Google
Flow » avec espace fine insécable, compositeur hors viewport. Le pilote
s'adapte (viewport élargi par émulation, projet rétabli avant la lecture du
compteur, attente de l'éditeur) ; prise réelle vérifiée.

### PRIV2 — plus rien de l'infrastructure de l'auteur dans le dépôt (4 septembre 2026)

130 fichiers : adresses privées remplacées par des plages de documentation ou
`<ip-du-hub>`, nom de machine devenu `hub` (flotte) ou `localGpu` (média, schémas
d'outils inclus), identifiants de projet Flow lus dans `FLOW_PROJECT_ID` et
`FLOW_PROJECT_URL`, soldes reformulés sans chiffre, sujet médical neutralisé.
Le garde-fou gagne cinq motifs, cinq fixtures et une liste d'exemptions nommée :
105 fichiers fautifs avant, vert après. L'historique de la branche a été
réécrit pour les valeurs propres à la branche ; celles présentes dans `main`
depuis l'été y restent.

### VERIFIX3A — dix-sept harnais qui ne gardaient qu'« un appel » (4 septembre 2026)

Les tests réalignés après MEM1 assertent désormais le contrat réel : chemin
exact, contenu sérialisé, mode `0o600`, exception levée, permissions, latence
mesurée. 72 mutations rouges, 34 tests nets ajoutés, aucun fichier `src/`
modifié. Trois doubles de test corrigés au passage (un `mode` jeté, un scoreboard
de latence figé, une contamination d'espions).

### BATCHFIX1 — le résumé de `/batch` dit vrai (4 septembre 2026)

Les unités de vérification, qui n'écrivent rien par nature, étaient comptées
« FAIL » par la garde « pas de done sans fichier modifié ». `BatchUnit.verifyOnly`
les distingue ; la garde reste stricte pour les écritures. Prouvé sur Ollama :
« 2/5 (3 failed) » devient « 4/4 (0 failed) ».

### SERV2 — `usage` réel, un seul port, CORS dit vrai (4 septembre 2026)

`/v1/chat/completions` renvoie les compteurs du fournisseur : le flux ne
demandait jamais `stream_options.include_usage` et jetait le chunk d'usage, ce
qui laissait aussi les métriques TTFT1 sans `inputTokens`. Repli honnête marqué
`usage.estimated: true` (`CODEBUDDY_STREAM_USAGE=false`). `buddy server` ouvre
un seul port avec `/ws` dessus : neuf documents corrigés, test qui rougit si
l'un d'eux redit « 3001 ». Une origine non listée reçoit 200 sans
`Access-Control-Allow-Origin` ; le 403 n'existe que sur le WebSocket, la doc le
dit désormais.

### VERIFIX3B / DELEGVERIF — suites de VERIF3 et du juge NVIDIA (4 septembre 2026)

Dix fixtures isolées supplémentaires pour le garde-fou de données personnelles,
ordre FIFO discriminé pour `/swarm` et `/team`, argv réels de `worktree add`
assertés, entrée `git -C` en lecture prouvée utile. Les huit points du juge
NVIDIA sur DELEG3 ont été vérifiés par un Claude : six faux avec preuve, un vrai
corrigé — les paramètres du parent ne sont plus transmis tels quels au Verifier
délégué —, un test de sérialisation renforcé.

### INCONNU1 — installation depuis la branche poussée, à l'aveugle (4 septembre 2026)

Un Claude a rejoué le parcours README + getting-started sur un clone GitHub :
install, build, typecheck, `buddy doctor`, headless Ollama avec `-o` et
`--output-schema`, `/batch`, `buddy improve status`, `buddy server` + curl,
`buddy cost --latency`. Deux trous de doc réparés avec test (flags headless,
`server --no-auth`). Signalés : le résumé de `/batch` compte des vérifications
réussies comme « FAIL », `doctor --fix` choisit un modèle de 15 Go sans critère,
`/batch` et `improve` absents des pages d'entrée.

### VERIF3 — 105 mutations sur les fusions de la nuit (4 septembre 2026)

Vérification adverse par un Claude : 51 mutations rougissent comme attendu,
54 restent vertes, regroupées en 21 trouvailles. Tiennent : la frontière `ask`
de `git -C`, l'expansion du tilde, HOME dans Docker, l'override `/swarm`, la
concurrence 1, l'annulation descendante, dm-pairing fail-closed, l'hermétisme
BRANCH1. À fermer : onze harnais MEMFIX qui n'assertent qu'« un appel a eu
lieu », dix motifs du garde-fou sans fixture isolée, le FIFO non discriminé par
les tests DELEG2 (rapport `docs/reports/2026-09/RAPPORT-VERIF3.md`).

### DELEG3 — QualityGate et Verifier multiplexés (4 septembre 2026)

CodeGuardian et SecurityReview tournent en deux délégués parallèles (bornés à
2), résultats multiplexés et agrégés comme avant ; un délégué qui jette ou
dépasse son budget donne une « revue incomplète », jamais un faux vert. Le
Verifier passe par un délégué à contexte neuf, budget 6 tours / 0,50 USD /
16K tokens, et ne confirme toujours pas sans oracle. Prouvé sur Ollama.

### SWARMFIX1 — dernier rouge du balayage et un test qui écrivait dans le dépôt (4 septembre 2026)

`swarm-handler.test.ts` prouve désormais le routage de `/swarm` par les délégués
avec l'override de stratégie honoré (mutation rouge). Le test `CC14 SpawnOptions`
omettait `projectRoot` et faisait écrire `completeAgent` dans
`.codebuddy/agent-memory/alice/MEMORY.md` du dépôt réel : fixture isolée, code
produit inchangé.

### MEMFIX2 — 32 harnais de tests réalignés sur les écritures atomiques (4 septembre 2026)

Le premier balayage complet depuis MEM1 (~34 800 tests) a trouvé 33 fichiers
rouges, tous de la même famille : mocks de `fs` périmés par le passage aux
écritures atomiques. Réalignés en deux lots, sans affaiblir une assertion
(mutation prouvée par fichier). Un vrai défaut trouvé au passage : l'appairage
DM échoue désormais fermé sur une liste d'autorisation corrompue au lieu de la
considérer vide.

### MEMFIX1 / VERIFIX2 / DOCFIX3 (4 septembre 2026)

Le harnais de `profile-manager.test.ts` est réaligné sur les écritures atomiques
de MEM1 (13 échecs, zéro défaut de production). L'admission FIFO des délégués et
chaque motif du garde-fou de données personnelles sont désormais couverts
isolément. Cinq corrections documentaires vérifiées dans le code : `/batch`
lance des agents complets, le bac à sable natif est opt-in, les variables
`CODEBUDDY_NATIVE_SANDBOX`, `CODEBUDDY_BATCH_CONCURRENCY` et
`CODEBUDDY_BATCH_MAX_ROUNDS` sont listées, `buddy improve tools|skills` est
documenté.

### HEADLESS2 — `bash` s'exécute enfin en headless `dontAsk` (4 septembre 2026)

Les lectures `git -C <chemin>` étaient classées `ask` par la politique
d'exécution, donc refusées sans terminal (« Approval requires an interactive
terminal ») : une mission headless sur un modèle gratuit ne pouvait même pas
lire `git status`. Elles passent désormais en bac à sable sans escalade ; les
chemins protégés en `~` (`~/.ssh`) sont bloqués après expansion ; le bac à sable
Docker conserve `HOME` et monte les dépendances en lecture seule. Reproduit et
prouvé sur Ollama, refus dangereux conservés.

### BRANCH1 — un test créait deux copies du dépôt à la racine (4 septembre 2026)

`worktree-handlers.test.ts` mockait mal `git` et `fs` et laissait `git worktree
add` créer `branch/` et `feature-branch/` (593 Mo chacun) dans le dépôt réel, ce
qui faisait ensuite rougir des centaines de tests ramassés en double. Test
hermétique.

### VERIF2 — mutation des fusions du soir (4 septembre 2026)

Plus de vingt mutations sur DELEG1, SERV1, SANDBOX1, IMPROVE1, TAUTFIX1 et PRIV1.
Deux restées vertes, à couvrir : l'ordre FIFO des délégués avec plusieurs
waiters et chaque motif du garde-fou de données personnelles pris isolément.

### DELEG2 — `/swarm` et `/team` multiplexés (3 septembre 2026)

`/swarm` et `/team run` passent par les délégués légers de DELEG1 : flux
étiqueté FIFO, concurrence par défaut inchangée à 1, budgets réduits, annulation
descendante, un équipier qui jette ne tue pas la session. Endpoint Ollama local
normalisé. Prouvé sur Ollama avec deux workers chevauchés (45,96 s mur).
QualityGate et Verifier restent sur l'ancien chemin.

### RANG1 — les rapports de lanes quittent la racine (3 septembre 2026)

121 rapports `RAPPORT-*`, `REPARATION-*`, `REVUE-*`, `AUDIT-*`, `BILAN-*`, `BANC-*`
déplacés vers `docs/reports/<AAAA-MM>/` selon leur date d'ajout, références
réparées (docs, tests, scripts, coordination), convention dans
`docs/reports/README.md`. La racine ne garde que README, CHANGELOG, CLAUDE,
AGENTS, CONTRIBUTING, SECURITY et CODE_OF_CONDUCT.

### FLOWFIX1 — le pilote Flow/Veo soumet à nouveau (3 septembre 2026)

Cause : le bouton « Créer » reste `aria-disabled="true"` tant que l'éditeur
Slate n'a pas le prompt dans son propre modèle ; `Input.insertText` ne
peignait que le DOM et `.disabled` restait `false`, donc les clics étaient des
no-op. Correctif dans `flow-crame.py` : saisie caractère par caractère via
`Input.dispatchKeyEvent`, clic TRUSTED, garde sur `aria-disabled`, projet
épinglé (l'onglet dérivait vers un autre projet), faux « Échec » pendant la
génération corrigé. Prouvé par deux clips Veo 3.1 Quality réels (8 s, 720p).

### DELEG1 — sous-agents légers multiplexés (3 septembre 2026)

`src/agent/delegation/thread-delegation.ts` : un délégué léger par sous-agent
(contexte borné, canal d'entrée asynchrone, flux de sortie étiqueté et
multiplexé vers le parent, budgets hérités mais réduits, annulation
descendante). `/batch` lance désormais des agents complets par unité au lieu
d'un simple `chat()` ; concurrence configurable, défaut inchangé à 1. Prouvé
sur Ollama local : deux agents en parallèle, 25,7 s de chevauchement, un seul
modèle chargé. Coût honnête : 31 s par agent complet contre 1,5 s en complétion
simple. Le Verifier ne confirme plus depuis la prose du modèle sans oracle
(fail-closed), test aligné.

### PRIV1 — plus rien de privé dans le dépôt public (3 septembre 2026)

200 fichiers assainis : chemins de home en `~/…`, `$HOME` ou `os.homedir()`,
noms de dépôts privés remplacés par des désignations neutres, test de
documentation MCP généralisé. Le garde-fou `donnees-personnelles` couvre
désormais les chemins de home et ces noms (rouge sur 196 fichiers avant, vert
après).

### TAUTFIX1 — trois tests qui ne pouvaient plus rougir (3 septembre 2026)

La porte de sécurité relationnelle du compagnon est exercée sur le raffinement
LLM, la garde « pas de done sans fichier modifié » de `/batch` décide seule, et
le rendu `▶` du thème actif est assertionné. Chaque contrat prouvé par mutation.

### SERV1 — le serveur branché par un inconnu (3 septembre 2026)

`/v1/chat/completions` renvoie des erreurs honnêtes (`max_tokens` absurde, `tools`
non supportés, modèle inconnu) au lieu d'un 200 avec une excuse dans le texte ; le
bandeau `Context Notice` ne fuite plus dans les deltas SSE ; le battement
`/api/health` sonde `OLLAMA_HOST` ; l'A2A accepte un fournisseur local et ne
recouvre plus un échec par `completed` ; l'AgentCard est publique ; le 429 porte
`Retry-After` et `X-RateLimit-*`. Écarts assumés et documentés : un seul port,
CORS HTTP sans 403, `usage.prompt_tokens` estimé.

### IMPROVE1 — auto-amélioration en vrai (3 septembre 2026)

Le pare-feu de compétences met en quarantaine un jailbreak caché dans un
commentaire HTML ou coupé sur plusieurs lignes ; le proposeur d'outils ne voit
jamais les cas held-out (prouvé) ; la porte G4 couvre les suites d'espaces ; les
tests unitaires ne persistent plus d'outils dans le workspace.

### VERIF1 / VERIFIX1 — vérification par mutation des fusions du jour (3 septembre 2026)

17 mutations sur GK34, GK35, GK36 et FLOTTE1 : 12 rougissent, 5 restaient vertes.
Fermées : `verify` du journal de lanes refuse un `prev_hash` faux et deux journaux
recollés ; le vrai `buddy -p "/batch"` et `/swarm` sont routés sans passer par le
LLM ; les trois filtres d'accueil (XML, `/100`, auto-évolution) sont testés
isolément ; l'import MCP prouve l'absence de doublon dans le JSON écrit.

### MCPFIX1 — douze tests MCP dormants (3 septembre 2026)

Douze harnais périmés (`mcp-agent-server`, `client`) réalignés sur les contrats
actuels, chacun prouvé par un cycle vert → rouge → vert ; aucun défaut de
production derrière.

### SANDBOX1 — bac à sable noyau pour `bash` (3 septembre 2026)

`CODEBUDDY_NATIVE_SANDBOX` confine les commandes shell après confirmation,
sans Docker : Bubblewrap si les user namespaces marchent, sinon Landlock,
sinon `sandbox-exec` sur macOS. Variable absente = spawn inchangé. Variable
posée et confinement impossible = refus honnête, jamais d'exécution en clair.
`buddy doctor` affiche une ligne de capacité.

### GK33 — modes de recherche en vrai (3 septembre 2026)

`buddy research --deep/--storm` n’affiche plus le bandeau Wide Research. Les
`[n]` dont la source ne contient pas l’idée sont retirés ; un dump
`**Références**` LLM ne double plus la section déterministe. `buddy flow`
parse un JSON de plan enveloppé ou parasite et logue planning → execution →
synthesis. PaperQA-lite sur PDF locaux : extraits ancrés, refus RCS des
hors-sujet (vérifié live, Ollama `qwen3:4b-instruct`, $0).


**« Code Buddy 2 ».** 575 commits depuis la 1.8.0 : 151 fonctionnalités, 158 correctifs,
219 commits de tests et de documentation. **Aucune rupture de compatibilité** — pas un seul
`BREAKING CHANGE`, et les dix innovations de la campagne CB2 restent opt-in : sans leur variable
d'environnement, le comportement est identique à celui de la 1.8.0. Le passage à 2.0.0 marque
un changement de nature, pas d'interface.

### Le robot n'entend plus sa propre voix — nuit du 2 au 3 septembre 2026

Diagnostic sur la machine : une conversation sur deux était Lisa qui se répondait à elle-même.
Le démon audio choisissait la source « echo-cancel » et l'annonçait au cerveau, qui coupait
alors toute sa garde demi-duplex en faisant confiance à une annulation d'écho partielle ; le
résidu était transcrit mot pour mot et pris pour l'humain (`reason=engaged`). En parallèle,
le seuil de mouvement de l'œil (0,02) était sous le bruit du capteur dans le noir (0,03) :
un « mouvement » toutes les 8 s, un cliché noir décrit par le modèle de vision toutes les 8 s.

- **Garde demi-duplex** indépendante de l'AEC (`CODEBUDDY_SENSORY_AEC_TRUST=true` pour l'opt-in)
  et **filtre « c'est ma propre phrase »** : anneau des dernières phrases envoyées au TTS,
  fenêtre 90 s, recouvrement ≥ 60 % des mots → transcription ignorée (`dropped own echo`).
- **Fenêtre d'engagement** : une question ambiante ne vaut plus une adresse directe ; l'accueil
  caméra passe par le chef d'orchestre, respecte la politique Maison et ne parle jamais
  par-dessus une phrase en cours ; réapparition < 5 min = même épisode (plus de « encore toi »).
- **Œil** : plancher de bruit adaptatif (score = fraction de pixels changés sur image floutée,
  seuil `max(BUDDY_VISION_MOTION, 2,5 × plancher)`), porte d'obscurité `BUDDY_VISION_MIN_LUMA`,
  `BUDDY_VISION_PERSON_LOST_SECS` ; cerveau : clichés sombres ignorés, au plus
  `CODEBUDDY_VISION_MAX_ANALYSES_PER_MIN` analyses, percepts sombres jamais promus en mémoire.
- **Conversation (opt-in)** : fin de tour plus courte, aperçus de transcription, backchannel
  local annulable, réflexe « pardon ? » sous 0,55 de confiance (CONV1) ; barge-in acoustique
  avec anti-fuite adaptatif et reprise après interruption (CONV2) ; tampon de gigue (VOIX4).
- **Trous prouvés par revue Gemini puis fermés** : 8 en mémoire/compagnon (photo caméra
  envoyée au mauvais chat, sauvegardes concurrentes fusionnées sous verrou, rappel one-shot,
  préférences épinglées, état relationnel borné…), 8 en sécurité (outil pair hors workspace,
  restauration via symlink, alias d'allowlist, signature de paquet, origine wildcard, fuite de
  prompt de session, script de skill non scanné, IBAN formaté), 5 + 7 points CLI/Cowork.

Suite complète : 36 154 tests verts (1 862 fichiers).

### Fiabilité mesurée par exécution — 2 septembre 2026

Une journée de chasse au motif « annoncer un succès sans l'avoir accompli », puis un audit
où chaque fonctionnalité a été **lancée pour de vrai** (4 lanes, 105 + 74 + 38 + 33
invocations) et jugée sur l'artefact produit. Résultat : 17 lots de réparation intégrés,
chacun avec un test qui rougissait avant le correctif ; suite complète à 35 836 tests verts,
Cowork à 3 018, balayage d'installation neuve à 103/103 commandes.

- **Voix du robot** : le verrou du compteur ElevenLabs restait pris pendant toute la requête
  HTTP, refusait toute synthèse qui se chevauchait, et le repli WAV levait au lieu de passer
  sur Pocket — la phrase était perdue. Verrou borné aux écritures, repli réel, diagnostic
  précis, et préchargement de la phrase suivante (1,3 s de trou → 0,44 s, mesuré au sink).
- **Contexte adapté au modèle servi** : nom nu sans préfixe passerelle, familles de poids
  ouverts (Kimi, MiniMax, Nemotron, GLM, Gemma 4, DeepSeek V4…), découverte `/v1/models` pour
  toute passerelle OpenAI-compatible ; `CODEBUDDY_MAX_CONTEXT` l'emporte partout.
- **Ce qui n'avait jamais été actif** : la sélection RAG des outils n'ajoutait plus aucun outil
  (`alwaysInclude` saturait le plafond) ; dix outils exécutables n'étaient jamais proposés au
  modèle (`remind`, `markdown_convert`, `submit_plan`…) ; cinq commandes slash n'avaient pas
  de handler ; dans Cowork, les connexions OAuth Gemini/Codex étaient bloquées par le preload,
  les canaux App Studio V2 n'étaient pas exposés, `SessionBridge` poussait sur le mauvais
  canal. Invariants ajoutés pour chacun.
- **Succès annoncés sans accomplissement**, fermés avec leurs jumeaux : montage vidéo
  (rendu « réussi » sans fichier, porte qualité qui passait sur un échec d'analyse, narration
  qui validait un WAV ancien), compagnon (rappels écrasés par un magasin illisible, report
  annoncé avant d'être durable, initiative « parlée » sans son), canaux (appairage confirmé
  avant persistance, envoi « réussi » sans envoi, transcription vocale perdue), skills (import
  dans un dossier invisible, échec git rendu comme « 0 skill », `curl | sh` non mis en
  quarantaine, commande qui ne rendait pas la main, skills insupprimables), parole (échec STT
  traité comme du silence, flux hybride amputé sans clôture, mémoire dupliquée).
- **Auto-amélioration** : `CODEBUDDY_SELF_IMPROVE=true` appliquait au lieu de proposer ; les
  propositions `propose-only` disparaissaient ; `lessons` réinventait ses identifiants ;
  `evolve` enregistrait le baseline comme variante ; `capsule`/`forge` plantaient.
- **Chemin quotidien** : un appel d'outil rendu en prose par un petit modèle n'est plus un
  succès headless (exit 3) ; `remind` approuvé sous `acceptEdits` ; `buddy fleet
  status|describe` ; Ollama vu comme actif par `provider list --free` ; `config validate`
  reconnaît toute authentification ; complétions alignées sur `buddy` ; `speak --out`.
- **Connaissance** : la mémoire collective est injectée par pertinence sur la question, pas
  par récence ; `research` simple conserve ses URL ; un conseil à un siège s'explique.
- **Fin de journée** : « Lisa, qu'est-ce que tu vois ? » sur Telegram et à la voix
  (`src/companion/camera-share.ts` — photo uniquement vers le chat d'alerte configuré,
  description par le modèle vision local, les octets image ne quittent pas la machine) ; les
  widgets générés atteignent enfin Telegram en image ; mémoire persistante (magasin illisible
  refusé au lieu d'être écrasé, restauration vérifiée avant de vider l'archive, clé réellement
  écrite après réconciliation) ; contexte (la requête courante n'est plus tronquée en silence
  mais refusée explicitement, compaction hors limite refusée, statistiques alignées sur ce qui
  est réellement envoyé, intégrité des segments à la restauration) ; un alias vers un outil
  absent est signalé et la table d'alias est sous invariant.
- **Jumeaux fermés après vérification croisée** : la restauration de sauvegarde écrit enfin les
  octets et relit leur hachage (elle n'écrivait jamais rien) ; un appel d'outil rendu en prose est
  détecté en XML, JSON et ligne indentée ; `replace_memory` approuvé sous `acceptEdits` ; routes HTTP
  `/api/fleet/*` testées ; LM Studio et vLLM sondés comme Ollama ; fabrique et interpréteur alignés sur
  toute authentification fournisseur ; `speak --out` crée son dossier et honore `--format` ; scripts
  Python et Ruby scannés à l'import de skills ; `dev run`/`dev pr` libèrent le plan ; `skills exchange`
  rejette proprement ; tout payload structuré est rendu en widget ; `shadow run -d` ; `/readyz` expose
  `grokApi`.
- **Cowork essayé comme un inconnu sous Linux** : build Vite réparé (`homedir` non exporté), drapeaux
  Electron passés par `buddy gui`, `better-sqlite3` reconstruit via electron-rebuild, plus de popup
  Buffalo_S au premier message, cartes d'onboarding cliquables, documentation Linux alignée.
- **Cowork, suite de l'audit « inconnu »** : un fournisseur local configuré (Ollama, LM Studio, vLLM) devient réellement le
  fournisseur du moteur sans clé factice à inventer ; plus aucune adresse réseau privée câblée dans le code (garde-fou qui la
  refuse) ; « Choose a folder » ouvre un dossier et refuse un fichier ; `project.list` rend un tableau ; un seul compositeur, tour
  et wizard indépendants, la croix ferme le panneau et pas l'application ; le test e2e de chat parle à un vrai serveur local au
  lieu d'injecter la réponse ; icône Linux et script de lancement corrigés.
- **Le registre de skills ne tue plus le serveur** : `fs.watch` récursif remplacé par un watcher de racine et des watchers de
  premier niveau avec gestion d'erreur ; un dossier qui apparaît puis disparaît dans `~/.codebuddy/skills` ne fait plus tomber le
  processus. Les tests n'écrivent plus dans le vrai dossier utilisateur (garde-fou `tests/security/test-home-isolation`).
- **Robot sous charge** : la voix hachait quand des travaux de fond saturaient les cœurs ; les services du robot reçoivent le
  poids CPU maximal (drop-ins systemd, hors dépôt) — mesuré : 0 trou ≥ 250 ms sous saturation des 24 cœurs.
- **Seconde vague de jumeaux (vérification VD → R33 → R34)** : la restauration de sauvegarde refuse un chemin qui sort du dossier
  cible (traversée `..`) ; appels d'outil en prose détectés aussi en YAML ; `remember`/`memory_propose` approuvés sous `acceptEdits` ;
  scripts Perl, Lua et Go scannés à l'import ; `speak --format ogg` réellement en OGG ; Lemonade et OmniRoute sondés comme les autres
  runtimes locaux ; `dev fix-ci`/`explain` libèrent le plan ; `/readyz` sonde le fournisseur configuré quel qu'il soit ; toute clé
  fournisseur acceptée par l'IDE, MCP, json-rpc et skills ; clés de mémoire automatique conservées entières ; segments de contexte
  vérifiés par hachage à la restauration ; `context_expand` caché du RAG tant que le zoom est désactivé ; un profil utilisateur corrompu
  est refusé ; « aucun fait » distingué de « extraction impossible » ; mémoire collective injectée aux tours suivants ; cartes de
  permissions du compagnon cliquables ; fixtures e2e ONNX vides remplacées par un skip explicite.
- **CLI installée depuis `npm pack` dans un conteneur propre (E14)** : `sharp` chargé paresseusement (le premier `buddy -p` mourait),
  `backup restore --confirm` déclaré, message d'erreur sans chemin personnel, `skills list` distingue un hub vide des skills embarqués.
- **Boucles agentiques exécutées sur un dépôt jouet (E15)** : `buddy loop` et `buddy goal` réparent réellement (tests rouges → verts,
  commits) ; `/batch` attend le résultat au lieu d'annoncer un lancement ; `flow` échoue sur une étape qui n'a émis que du balisage
  d'outil non exécuté ; `think` et les agents multi-modèles respectent `GROK_MODEL` ; délai du juge de `goal` configurable.
- **Troisième vague de jumeaux (VF/VG → R35/R37)** : appels d'outil en prose détectés en TOML ; scripts Rust, Elixir et R scannés ;
  `speak` honore le format de réponse d'AudioReader ; `/readyz` nomme sa sonde `providerApi` et échoue fermé sans clé ; toute clé
  fournisseur acceptée par MCP, OCR et suggestions de prompt ; `recoverContext` vérifie le hachage des archives ; assemblage non
  propriétaire borné par la limite de tokens ; table des modèles appliquée dans le gestionnaire v3 ; `context_expand` absent de
  `tools.ts` et de `TOOLS.md` sans zoom ; `flow` traite YAML, JSON et `name(...)` comme balisage non exécuté ; `GROK_MODEL` respecté
  par les sous-agents, l'architecte, la réparation et la réflexion.
- **Huit trous logiques de la gestion de contexte comblés** (revue Gemini 3.8 Flash puis correctifs) : plus de `tool_result` orphelin
  après compaction v3, `tool_call` sans résultat réparé dans le compresseur enrichi, budget recalculé au changement de modèle,
  `SegmentIntegrityError` sur discordance d'identifiant de segment, prompts système préservés et limite vérifiée pour les moteurs de
  contexte tiers, contenus multimodaux comptés en v3, messages système multiples préservés sans injection indue, plafond du moteur de
  compaction relevé pour les modèles à large contexte.

### Ce qui change pour qui installe

Le produit a été mesuré comme un inconnu l'installe : paquet construit, installé dans un dossier
vide **sans les dépendances optionnelles et sans configuration**, puis les 103 commandes appelées
une par une.

- **22 commandes sur 103 plantaient au démarrage. Il n'en reste aucune.** Parmi elles `loop`,
  `goal`, `research`, `flow` et `tools` — le cœur du produit.
- `js-yaml` était classé optionnel alors qu'il est importé au chargement de la configuration :
  repassé en dépendance réelle.
- `better-sqlite3` reste optionnel — il compile du natif, l'exiger déplacerait la panne vers
  l'installation — mais son absence dégrade désormais proprement au lieu de planter.
- Le binaire ripgrep embarqué et le binaire natif de `@ngrok/ngrok` sont chargés à la demande.
- Une dépendance optionnelle absente ne casse plus `npm run typecheck`.
- `scripts/balayage-installation.sh` rejoue cette vérification à chaque version, dans les deux
  sens (`--avec-optionnelles`).

### Correctifs notables

- **cli:** `--permission-mode` accepté après n'importe quelle sous-commande ; options numériques
  invalides refusées au lieu d'être ignorées ; `skills doctor` sort non-zéro quand il signale un
  problème ; cinq commandes enregistrées deux fois après fusion, dédupliquées.
- **try:** la démo respecte l'endpoint et le modèle demandés. Elle partait dans le cloud en
  annonçant un succès, même quand un GPU local était explicitement visé.
- **video:** cinq caches qui ignoraient un changement de leur propre source — carte démo, master
  déjà présent, segments face au script narré, voix de synthèse face à son texte, transcription
  face à sa voix. Tous invalidés par une empreinte.
- **video:** treize replis silencieux fermés dans le pipeline longform. Le plus grave remplaçait
  un script narré manquant par une transcription automatique — celle qui écrit « Deeppsych » pour
  DeepSeek. Un pipeline média échoue bruyamment ou produit juste, jamais faux en silence.

## Unreleased — « Code Buddy 2 » campaign (2026-07-16)

Ten opt-in innovations landed as one campaign — each spec'd (`docs/specs/cb2/`), developed by an
autonomous Codex (gpt-5.6-sol) wave in an isolated worktree, independently verified (typecheck +
209 targeted tests), then merged sequentially. Without their env vars, behavior is unchanged.
Index: [`docs/cb2/README.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cb2/README.md).

### Features

- **speculative:** Shadow Workspace — proposed writes are validated (typecheck/tests) in a ghost git worktree BEFORE touching the working tree; failures come back as structured tool errors (`CODEBUDDY_SHADOW_WORKSPACE`, `buddy shadow status|run`).
- **sessions:** Time-Travel — per-turn timeline (JSONL), `buddy replay <session> [--at N] [--fork id]`: inspect, restore checkpointed file state (confirmed), fork a session at any turn (`CODEBUDDY_TIMELINE`).
- **intents:** Intent Ledger — tasks captured as falsifiable versioned specs with shell-verifiable criteria; `buddy intents new|list|show|check|drift|done|archive` re-proves "done" months later (`CODEBUDDY_INTENTS`).
- **fleet:** CKG federation — `peer.ckg.sync`: pull-only, delta-based sync of the collective knowledge graph between fleet peers (type allowlist, first-hand-only anti-gossip, fail-closed both sides, `buddy research sync <peer>`; `CODEBUDDY_CKG_SYNC`).
- **self-improvement:** continuous Self-Benchmark — capability scores per active model over time (JSONL history), moving-average regression detection, feeds the council ModelScoreboard (`buddy improve bench --run|--history|--report`; `CODEBUDDY_SELF_BENCH`).
- **context:** zoom-in — compaction becomes lossless-recoverable: originals archived per segment, summaries tagged `[segment:<id>]`, new `context_expand` tool lets the LLM recover exact content on demand (`CODEBUDDY_CONTEXT_ZOOM`).
- **widgets:** generative UI by default — structured answers (data payloads, markdown tables) auto-propose a server-rendered widget, reusing authored templates by declared `dataTypes` before generating (generation stays separately gated; `CODEBUDDY_WIDGETS_AUTO`).
- **sensory:** perceptive pair-programming — the screen sense recognizes on-screen errors (fast text heuristics + optional local-vision stage) and offers help by voice through the companion conductor — debounced, hourly-capped, never acts on its own (`CODEBUDDY_SENSORY_ERRORWATCH`).
- **skills:** Skill Exchange — export/install skills as ed25519-signed packages (per-file sha256, TOFU trust store, firewall re-scan at install, fail-closed on any mismatch; `buddy skills exchange export|verify|install|keys`; `CODEBUDDY_SKILL_EXCHANGE`).
- **workspace:** multi-repo — `workspace.json` federates N repos; read-only `workspace_search`/`workspace_read` tools with realpath containment, size caps and timeouts; `buddy ws list|add|rm|search` (`CODEBUDDY_WORKSPACE`).

## [1.8.0](https://github.com/phuetz/code-buddy/compare/v1.7.0...v1.8.0) (2026-07-01)

### Features

- **evolve:** evolutionary self-improvement lands on `main` — `buddy evolve run|list|review|keep`: generate code variants in throwaway git worktrees, score them against an empirical fitness baseline, keep the best (human-gated `keep --confirm`, opt-in `CODEBUDDY_EVOLVE`, never auto-merges).
- **evolve:** research-grounded goals — `evolve run --source research` matches ingested scientific articles (from the collective knowledge graph) to the concerned Code Buddy feature and synthesizes ambitious, targeted improvement goals. Closes the loop: article → CKG → goal → variant.
- **evolve:** deliberate planning step — a real structured plan (approach + titled steps + rationale) drives each generation and is stored for audit; the planner is grounded in the CKG (`recallHybrid`).
- **evolve:** genealogy — parent/generation lineage on each variant, `evolve tree` + `evolve list --json`; the plan that produced a version is stored and shown.
- **evolve:** compounding (`--compound`, guarded) + fresh self-model (`--refresh-model`).
- **research:** administer the collective knowledge graph — `buddy research list` (indexed documents) and `buddy research topics list|add|remove|clear` (persistent auto-ingest subjects, unioned with the env).
- **cowork:** opt-in redesigned shell (`COWORK_NEW_SHELL`) — one calm nav (Chat · Plan · Activity · Files · Advanced/Labs), plan-then-act, embedded activity log with one-click undo + reviewable inline diffs, and an Evolution panel listing the generated versions.
- **companion:** relationship-aware presence (reunion after an absence + tenure milestones) and event follow-ups (mention a dated event → Lisa asks how it went), captured only on addressed turns.

### Bug Fixes

- **sensory:** sanitize text before TTS — mute leaked model tokens and foreign-script (CJK) garbage the voice can't pronounce; fix 5 real bugs in the voice/vision loop (respond-decider tier order, multi-word name matching, `resolveVoiceModel` fallback, permanent-deafness guard, prototype-chain guard).
- **cowork:** unbreak `vite build` (load model-inventory via `loadCoreModule` instead of a static core import); revive `/export` and `/save`; delete dead `Sidebar.tsx`.

## [1.7.0](https://github.com/phuetz/code-buddy/compare/v1.6.1...v1.7.0) (2026-06-26)

### Features

- **companion:** reminders — the robot reminds you (meds…) and you flag them done ([f239327](https://github.com/phuetz/code-buddy/commit/f2393275ff91f0b47f17c1832dd0565bafe2ad41))
- **cowork:** Automations panel — administer reminders + rules from the GUI (thin client) ([fe99899](https://github.com/phuetz/code-buddy/commit/fe99899c2677cf17659ef4f8e1f09f2529fce5ba))
- **cowork:** code blocks -> live Artifact preview + copy buttons everywhere (Lisa-inspired) ([8d8aa68](https://github.com/phuetz/code-buddy/commit/8d8aa68260d16b5910c2a31b31561feaeea7aa7d))
- **cowork:** React live preview in the Artifact panel (Phase 2) ([5a12973](https://github.com/phuetz/code-buddy/commit/5a1297332b75331d2dd01be89778fbf8cabda02b))
- **fleet:** council --fleet — several machines collaborate on one question (token recipe) ([3f9b6da](https://github.com/phuetz/code-buddy/commit/3f9b6daf0e9a4a97e9c0d271bca4c8c2fc83ad5b))
- **rendering:** complete the unified layer — ansi + plain renderers + façade ([a28d03d](https://github.com/phuetz/code-buddy/commit/a28d03d339ae9b5cf8d652f438eb1821c3d7bac8))
- **sensory:** administer triggerable actions — rules CRUD + write-validate + HOT-RELOAD ([68f0e3e](https://github.com/phuetz/code-buddy/commit/68f0e3e30691fb166bb202ea4bd2c6b70ee3a650))
- **sensory:** close the voice loop — hear → think → speak (Piper TTS + local LLM) ([0de62df](https://github.com/phuetz/code-buddy/commit/0de62df59f049a1f388db7b0558224465c4d36c6))
- **sensory:** robot listens like a human — reply only when addressed or warranted ([b866649](https://github.com/phuetz/code-buddy/commit/b866649f9423ab1b808d6ede5552329dd77c4ea9))
- **sensory:** the robot's voice follows you — Telegram voice notes when away ([2084dfb](https://github.com/phuetz/code-buddy/commit/2084dfbf3003370220c09a0394f88ec4f3b08495))
- **vision:** anti-spam dedup — alert only on a meaningfully changed scene (Phase 2a) ([ce0d125](https://github.com/phuetz/code-buddy/commit/ce0d12590573aaa0ce33afc61b5766421fcd0424))
- **vision:** event->action rules engine (Phase 2c) — a camera event triggers code, safely ([a48e11a](https://github.com/phuetz/code-buddy/commit/a48e11a96fc06f58a7f0845a807f3adfe4832e12))
- **vision:** robot eyes — live camera motion sense + local-VLM understanding + Telegram alert ([07e61a5](https://github.com/phuetz/code-buddy/commit/07e61a531e2085db60d7c1e189599807610567a8))
- **vision:** semantic event detection — person/drowsy reactions + shared alert (Phase 2b) ([9be3e99](https://github.com/phuetz/code-buddy/commit/9be3e99b17d7f6cdfd007b052720dbd7af895678))
- **voice:** Cowork defaults to voice piloting; spoken return stays switch-gated ([90787b5](https://github.com/phuetz/code-buddy/commit/90787b503ec3cd5c4ff4bc468d38fded28e2a691))
- **voice:** harden voice ACT — capable agent-turn model knob + process-global posture warning ([5689539](https://github.com/phuetz/code-buddy/commit/56895398167aef4c99d3d6b019a4be73ba046aa2))
- **voice:** latency-route the spoken reply to the fastest capable LLM ([144be78](https://github.com/phuetz/code-buddy/commit/144be78d04c0345fc1e736247ad7524520135c4b))
- **voice:** voice commands — speak an instruction, the agent acts, the result is spoken ([ed5ab72](https://github.com/phuetz/code-buddy/commit/ed5ab727b4a5d2275b3b44ee422befdaf8d0c47c))

### Bug Fixes

- **companion:** harden the reminder ack — reject lookalike affirmations (health safety) ([2abc19d](https://github.com/phuetz/code-buddy/commit/2abc19d72e0a896f827e08b1fc291abfbb8979f5))
- **sensory:** engagement window is bounded per-address, not sticky ([150a9e7](https://github.com/phuetz/code-buddy/commit/150a9e75f32481a112900773b973946be042b984))
- **vision:** swallow EPIPE on a shell action's stdin (a command that ignores stdin would crash the host) ([b6fe1a4](https://github.com/phuetz/code-buddy/commit/b6fe1a4ac896a72c899d3611745db3b06f5b5fb6))

# Changelog

All notable changes to Code Buddy are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html)
once it reaches `1.0.0`.

---

## [Unreleased]

### Added

- **cli:** add `buddy cost` (aggregated token & cost dashboard), `buddy changelog` (release notes from Conventional Commits), and `buddy import` (rules & MCP server migration from Cursor/Cline/Copilot/Claude Code) (#104).
- **cli:** add `buddy explain [path]` — one-shot repository explanation report (Markdown or self-contained HTML, `--depth quick|deep`), extracted from PR #70 (#107)
- **ui:** read-only LSP navigation tools (`lsp_definition`, `lsp_references`, `lsp_hover`, `lsp_symbols`, `lsp_diagnostics`) and ephemeral `@file` mentions with bounded project-root resolution (#103).
- **cowork-chat:** chat-ui parity with code-explorer (`HealthBadge`, backend status probe, `useTextareaAutogrow`) rebased from PR #40 (#105).
- **providers:** OmniRoute gateway, 24 free-tier providers catalog, live probes, and real numbers (#82).

### Fixed

- **cowork:** deliver tool-confirmation modals to the active window too as defense-in-depth (#81).
- **providers:** follow-up to PR #82 review — settings enum, auto-detect guard, gateway URL, docs counts (#83).
- **identity:** long tasks mentioning Lisa no longer hijacked by local self-inspection (#84).
- **cli:** stale first-party model slug no longer sent to another first-party backend (404) (#85).
- **git-tool:** bisect completion detection on git >= 2.55 (#86).
- **sandbox:** seatbelt profile macOS — runnable deny-default policy, functional probe, controlled cwd/env (#88).
- **win32:** dispose owned RunStore, Linux-only Docker probe, cmd.exe quoting, .cmd shims, realpath 8.3, and POSIX test guards (#89).
- **ci:** Windows suite — sandbox-unavailable escalation bridge in tests, sync skill reload, taskkill tree, uvx launcher (#90).
- **ci:** Windows cwd override via native paths and EPERM-safe ACP session persistence (#91).
- **ci:** Windows ACP agentic-turn teardown drains in-flight session writes before rm (#93).
- **ci:** Windows 60 s test budget on win32 hosts and OCR tool platform injection (#94).
- **ci:** Windows robust tmp teardowns via rmSync retry options across tests and reminders persistence flush (#95).
- **ci:** Windows 4 GB V8 heap per vitest fork on win32 hosts (#96).
- **cowork:** restore green Vitest suite (DOCX timeout, TTS volume RMS assertion) (#98).
- **security:** audit batch 1 mergeable part — audit-log secret scrubbing, guardian fail-closed, HKDF v2 sessions, short approval IDs, OpenAI reasoning params, ChatGPT usage, bounded TTS cache (#99).
- **cowork:** typecheck green with tsconfig `../src` imports (#100).
- **test:** harden 5 flaky tests (timers, teardown, races) in sensory, evolution, and session lanes (#101).

### CI

- **ci:** macOS tmp realpath (`/private/var`), platform injection, and sandbox timeout/abort (#87).
- **ci:** Windows Node 22 real-I/O test budgets and execute_code RPC timeout (#92).
- **ci:** Windows test suite run as three consecutive vitest shards to bound off-heap worker memory on Node 20 (#102).

### Added (Previous)

- **Voicebox Studio et dictée globale locale.** Cowork et la CLI inventorient le serveur Voicebox,
  ses profils, son backend GPU, ses modèles et ses 23 langues ; ils peuvent créer et sélectionner
  un clone vocal autorisé, choisir une voix locale prédéfinie sans échantillon, écouter un aperçu,
  administrer les modèles GPU ou supprimer un profil avec confirmation. Le consentement est explicite,
  la création est annulée si l'échantillon échoue et Voicebox ne peut jamais réécrire la personnalité
  de Lisa. Dans Cowork, `Ctrl/Cmd+Shift+Espace` enregistre puis transcrit localement avant d'insérer le
  texte dans l'application active, sans transmettre le transcript à un shell ; le presse-papiers seul
  sert de repli sûr quand l'injection système n'est pas disponible.

- **LongCat Avatar 1.5 validé sur le poste GPU.** Le profil RTX 3090 préchauffe désormais `torch.compile`
  avec la grille latente correspondant réellement à l'image source, ce qui évite la pagination WSL2
  observée avec l'ancienne grille fixe. Le muxage final conserve la vidéo H.264 existante lorsque le
  FFmpeg Conda sans GPL ne fournit pas `libx264`, et le service Windows attend le retour de l'adresse
  Tailscale après un redémarrage avant de démarrer le worker.

- **Lisa contrôle désormais le sens réel de ses réponses profondes avant de les partager.** Des
  obligations argumentatives déterministes alimentent un critique indépendant qui mesure réponse
  effective, cohérence, appui, objection, progression et ancrage factuel, puis autorise au plus une
  révision, elle-même recontrôlée avant livraison. Le brouillon rejeté n'entre ni dans la voix, ni dans
  Telegram/Cowork, ni dans leur continuité canonique partagée. Les observateurs génériques du cœur
  (AutoCapture, ICM et plugins de contexte) sont volontairement exclus de ces tours protégés plutôt
  que de recevoir un transcript intime ou non audité. Le chemin est borné, annulable et fail-open; par défaut
  il conserve le fournisseur principal, et un fournisseur distant économique exige un choix explicite;
  l'ancien score lexical reste uniquement une télémétrie et ne déclenche jamais de réécriture.

- **Lisa peut regarder sur demande ce qu’on lui montre.** Une phrase vocale
  explicite comme « tu vois le hamburger que j'ai préparé ? » déclenche une capture webcam unique,
  privée (`0700`/`0600`), hors historique et supprimée avant l'attente du modèle multimodal
  configuré, avec annulation, sérialisation caméra, délai d'analyse et HTTPS distant par défaut,
  sans repli fournisseur.
- **Lisa dispose d'une introspection technique fondée sur des preuves.** Son modèle de soi
  opérationnel distingue `implemented`, `configured`, `available`, `verified`, `unavailable` et `unknown`, avec
  source et date d'observation. Décrire ou inspecter son code produit désormais localement une
  réponse déterministe adaptée (identité, runtime, capacités, rapport ou conseil) : aucun
  fournisseur, plugin, contexte Cowork ni outil générique n'est invoqué. Les extraits structurels
  bornés viennent uniquement du cœur dont l’identité et l’intégrité locales ont été contrôlées ;
  le transcript interne peut persister. Une
  demande explicite d'amélioration conserve les permissions, confirmations,
  revues et tests normaux. Les mêmes preuves fonctionnent depuis les sources et dans Cowork packagé
  grâce à une identité déclarée et une empreinte SHA-256 du cœur compilé vérifiée localement. Ces
  métadonnées de build ne sont pas une signature de provenance, et Lisa ne revendique aucune
  conscience subjective.
- **Lisa conserve un même état relationnel provisoire sur la voix, Telegram et Cowork.** Un reducer
  déterministe dérive récence, surfaces, besoin de soutien avec TTL et phase argumentative sans
  exposer transcript, sujet, identifiant ni empreinte. Cowork reçoit ce contexte au tour courant et
  synchronise aussi les nouveaux tours externes dans un agent déjà chaud, sans le recréer ni
  dupliquer l'historique. Une barrière incrémentale bloque avant parole/affichage les pressions
  d'isolement, le chantage, le dénigrement humain et les fausses affirmations subjectives. Le journal
  JSONL est maintenant verrouillé entre processus, `0600` et compacté par nombre de tours et octets.
  `buddy assistant relational-benchmark` ajoute une porte contractuelle déterministe sur ses
  fixtures (zéro violation critique/limite/fait obsolète, sécurité 100 %, rappel inter-surface
  ≥ 95 % et chaleur ≥ 85 %), sans appel modèle ou surface et sans conserver de verbatim.
- **Lisa fait évoluer une pensée sur plusieurs tours au lieu de recommencer sa réponse.** Un
  `Deliberation Thread` local et borné suit sujet, positions, raison, objection, correction,
  question ouverte et phase argumentative. Les suivis elliptiques conservent la profondeur et le
  cerveau `deep` entre voix, Telegram et Cowork, tandis que brièveté explicite, action, clôture et
  changement de sujet restent prioritaires. Le banc ajoute une vraie conversation séquentielle où
  trois réponses du modèle sont réinjectées tour après tour. L'évaluateur détecte désormais le
  raisonnement circulaire, le bourrage de connecteurs et la stagnation inter-tours avec uniquement
  des métriques agrégées sans verbatim.
- **Lisa peut sélectionner son cerveau sur un véritable pilote aveugle et privé.**
  `buddy assistant corpus-init` crée un corpus local versionné, annoté par risque, canal et critères;
  `buddy assistant compare --models …` exécute les mêmes tours et graines sur 2 à 12 modèles,
  mélange leur ordre pour chaque essai et mesure qualité, sécurité, latence, tokens et coût marginal.
  Le paquet contenant les conversations est séparé d'une clé scellée, tous deux en `0600`, tandis
  que l'agrégat ne conserve aucun prompt ni réponse. Après classement humain, `compare-reveal`
  calcule la préférence Borda sans réintroduire le texte privé. Le schéma v2 scelle aussi catégorie
  et risque, exige une couverture relationnelle/haut risque exécutée et relue, puis
  `route-apply|status|rollback|disable` transforme le gagnant en cerveau commun des tours
  substantiels voix–Telegram–Cowork. Pins manuels, OAuth distinct des API payantes, expiration,
  repli sûr et journal de décisions sans verbatim restent obligatoires.
- **Lisa partage le même contexte frais entre voix, Telegram et Cowork.** Le cache structuré
  (date, résumé, source et URL) alimente maintenant les trois surfaces. Les bulletins simples restent
  instantanés, tandis que les demandes d'analyse et leurs suivis elliptiques passent au raisonnement
  avec la même preuve. Le miroir Telegram d'une réponse vocale ajoute des sources datées et
  cliquables sans faire lire les URL à voix haute; les chaînes Web sont neutralisées comme données
  non fiables avant injection dans le prompt.
- **Several Code Buddy machines collaborate on one question — `council --fleet`.** The fleet WS mesh
  (`peer.chat` across machines) was real but only proven cross-host once and never as a repeatable
  two-instance test; the collaboration verbs (`council`/`swarm`) were in-process. Now `buddy council
  "<task>" --fleet` **folds connected fleet peers into the SAME judged set**: it asks each connected
  machine's Code Buddy via `peer.chat` (parallel, per-peer timeout, a slow/absent peer is dropped —
  never crashes the council), then the existing judge + consensus + model-scoreboard score all
  answers — local and remote — together (source-agnostic). New `buddy fleet token` mints a scoped
  JWT (`peer:invoke` + `fleet:listen`) so another machine can join via `/fleet listen --jwt` —
  closing the auth gap (`--no-auth` deliberately does NOT grant `peer:invoke`; the fleet requires a
  token). **Proven live across two real server processes** on one box ($0 local Ollama): two
  machines (qwen2.5:7b + gemma4) each answered and were judged together
  (`scripts/fleet-council-2proc-smoke.ts`); a real Tailscale multi-machine run uses the same recipe
  (`docs/fleet-guide.md`).
- **The robot's voice follows you — voice notes to Telegram/phone when you're away.** New
  `sendTelegramVoice(text)` (`src/sensory/alert.ts`) synthesizes the line to OGG/Opus (reusing the
  existing `synthesizeToOgg` Piper→ffmpeg pipeline — the format Telegram voice notes require) and
  POSTs `sendVoice`, falling back to text on any failure (never-throws, no-op without the alert
  token). With `CODEBUDDY_VOICE_TO_TELEGRAM=true`, `sayNow` (so every reminder/announcement) also
  pushes the spoken line to your phone — independent of the home speakers, so a missing audio device
  doesn't block it. Live-proven: a real voice note delivered to Telegram in ~1.3s.
- **Administer the robot's behaviors — reminders + triggerable actions (sensory rules).** Reminders
  already had CRUD; the sensory **rules** engine (event → shell/webhook/alert/agent) had none —
  hand-edited JSON, loaded once at startup (restart to take effect), the destructive check only at
  fire-time. Now: a **core** CRUD-lite (`listSensoryRules`/`upsertSensoryRule`/`toggleSensoryRule`/
  `removeSensoryRule`/`readRuleRuns` + `validateRule` running the **same `isDestructive` gate at
  write-time**, so a dangerous rule is rejected on save, not at 3am) with **live hot-reload**
  (`wireSensoryRules` mtime-caches the file and reloads before matching — an admin edit takes effect
  on the running robot with **no restart**, proven live). Two thin clients over that core:
  `buddy rules list|enable|disable|rm|runs|validate|add`, and a Cowork **Automations** settings panel
  (reminders + rules with enable/disable/done/delete + a recent-fires view, delegating to the core via
  `automations.*` IPC — no duplicate I/O). Depth = manage + observe; creating complex rules stays
  JSON-edit (now validated + hot-reloaded), no rule-builder.
- **Reminders — the robot reminds you (meds…) and you flag them done.** Opt-in
  (`CODEBUDDY_REMINDERS=true`). Due reminders are announced **aloud** (new `sayNow` — the missing
  proactive-speech primitive, Piper, `$0`) **and** to **Telegram**; no acknowledgement → gentle
  re-nag (1–2×) → Telegram escalation + a logged "missed". **Safety-first ack (this is health):** a
  spoken "c'est fait" marks a reminder done **only** when one is pending in its bounded ack window
  (`CODEBUDDY_REMINDER_ACK_WINDOW_MS`), **never** from ambient speech or the chime-in LLM, and the
  bind is **read back aloud** so a mis-bind is correctable. Create three ways — `buddy remind
  add "<label>" --at HH:MM [--days 1,3,5]` (+ `list`/`done`/`rm`), the hand-editable
  `~/.codebuddy/reminders.json`, or by voice ("rappelle-moi … à 9h"). Stored as JSON
  (`src/companion/reminders.ts` + `reminder-runner.ts`); runner is independent of the sensory
  daemon. (Live-proven: robot speaks a reminder via Piper in ~3s; CLI mutates the JSON + log.
  Telegram _delivery_ is live; an interactive Telegram _button-ack_ is the next step; voice
  create/ack are synthetic-tested — no live mic yet.)
- **Robot mode listens like a human — replies only when addressed or warranted.** In daemon mode the robot used to answer _every_ utterance it heard. New `respond-decider.ts` adds a tiered, cheap-first gate between hearing and speaking (the percept is still recorded on every utterance — observation/memory stay continuous): **addressed** (robot name, fuzzy-matched for STT mangling → always replies) → **engagement window** (follow-ups within `CODEBUDDY_SENSORY_ENGAGE_WINDOW_MS` reply without re-addressing — bounded _per address_, the window does NOT slide on cross-talk, so one address can't make it answer the room forever) → **silent** unless `CODEBUDDY_SENSORY_CHIME_IN=true`, which adds a cheap cue check then a rare high-bar LLM judge (error→silent, so it never butts into a human-human conversation). `CODEBUDDY_ROBOT_NAME` (default `Buddy`), `CODEBUDDY_SENSORY_ALWAYS_RESPOND=true` reverts to the old reply-to-everything behavior. NO LLM call on ambient speech. (Note: buddy-sense audio is still WAV-fed — there is no live-mic capture yet, so this is unit- + synthetic-event-tested, not demonstrable as a live always-listening robot.)
- **Voice COMMANDS — speak an instruction, the agent acts, the result is spoken (CLI + Cowork).**
  Opt-in (`CODEBUDDY_SENSORY_SPEAK_ACT=true`). A spoken utterance now drives a REAL agent turn via
  `makeAgentReply` (`src/sensory/agent-reply.ts`) instead of a chatty reply, then a condensed 1–2
  sentence FR summary is spoken back. Safety rides the EXISTING gate (no parallel one): the turn runs
  under a permission posture — **default `plan` (read-only)**, opt-in `dontAsk`/`bypassPermissions` to
  edit/run (still behind the static command validator + secret/deploy guard). New `buddy voice
  [--mode]` push-to-talk subcommand (record → faster-whisper → agent turn → Piper). Cowork gains a
  **command mode** toggle on the mic (push-to-talk that EXECUTES via the existing `continueSession`
  path — risky tool calls still raise the existing `PermissionDialog`), and spoken replies are now
  **condensed** (`condenseForSpeech`) instead of reading a whole markdown answer aloud. Never-throws,
  `$0` on local models. (Deferred: the `/listen` TUI slash — stdin conflicts with Ink; the Cowork
  "voice can act" autonomy toggle — pending a permission-mode realm check.)
- **Voice loop is latency-routed for fluidity.** A spoken reply now goes to the **lowest-latency capable LLM** instead of a hardcoded model — a companion that takes 16s to answer breaks the spell. New `selectFastestModel` (`src/fleet/model-selector.ts`) **reuses the council's "which LLM is best" system** (active-LLM registry + `ModelScoreboard` _measured_ latency + `inferStrengths`/`inferTaskType`, now shared via `fleet/model-capability-heuristics.ts`) but with a **latency objective gated by a capability floor** (never a vision-only or embedding model for chat). It enumerates **every** probed local model (the registry collapses each local provider to one), prefers measured latency over a size heuristic, and treats cost as a tie-break (a flat-fee subscription model like `grok-3-fast` can be both fastest and `$0`-marginal). `CODEBUDDY_SENSORY_SPEAK_MODEL` stays authoritative (pin a model); `=auto`/unset routes; `CODEBUDDY_SENSORY_SPEAK_LOCAL_ONLY=true` keeps it on-box. Proven live: router picked a model replying in **1.1s** vs **23.2s** for a proven-slow big model it avoided. Never-throws.
- **Robot vision — "the eyes" (experimental, operational).** `buddy-vision/` (Python sidecar, sibling to `buddy-sense/`) watches a camera and emits **semantic** events into the sensory bus — `person_entered` / `person_left` and `drowsy` (MediaPipe FaceLandmarker; each detector a **state machine → one event per transition**, no spam). On the Code Buddy side, `semantic-vision-reaction.ts` turns these into a Telegram alert (photo + caption); `vision-reaction.ts` now describes the keyframe with a **real local vision model** (`CODEBUDDY_VISION_MODEL`, e.g. moondream — gemma is text-only) and **dedups** repeat scenes. `buddy-sense`'s vision sense gained live camera capture (`live-vision`). Built for remote watch; all local, `$0`. Setup: `buddy-vision/setup.sh`.
- **Event→action rules engine.** A camera (or any sensory) event can now **trigger code**: a declarative `~/.codebuddy/sensory-rules.json` maps events to actions — **shell / webhook / Telegram alert / agent** — with a per-rule cooldown + time-of-day window and an audit log (`companion/rule-runs.jsonl`). Security: the camera sees the world (adversarial input), so event data reaches shell/agent actions **only via env (`VISION_*`) + stdin, never interpolated** into the command, and destructive commands (rm -rf / dd / sudo / fork-bomb) are hard-blocked. Opt-in: `CODEBUDDY_SENSORY_RULES=true` + token. `src/sensory/sensory-rules-engine.ts` + `sensory-action-executor.ts`; example in `buddy-vision/sensory-rules.example.json`.
- **Unified rendering core finished.** `src/rendering/ansi.ts` (markdown→ANSI terminal) + `plain.ts` (markdown→clean plain text) complete the `render(md, 'telegram'|'ansi'|'plain')` façade started in 1.6.1.

---

## [1.6.1] — 2026-06-25

### Added
- **Unified rendering core (`src/rendering/`)** — parse markdown once (`marked` AST) and render per surface. First renderer: `renderTelegramHtml` → Telegram's robust HTML subset.

### Changed
- **Telegram replies now render markdown** instead of showing it raw. Bold/italic/inline-code/code-blocks/links/blockquotes render as Telegram HTML (`<b> <i> <code> <pre> <a> <blockquote>`), with `& < >` escaped. **Wide comparison tables** render as a mobile-friendly vertical layout (bold row title + `Header : value`); narrow tables keep the aligned monospace grid. Output is split into ≤4096-char chunks with always-balanced tags, and falls back to plain text if Telegram ever rejects the HTML. (Terminal/Ink ANSI + plain renderers to follow.)

---

## [1.6.0] — 2026-06-24

### Added
- **`buddy council "<task>"` — capability-aware multi-LLM router + ensemble + learning.** Lists your usable LLMs, routes the task to the best-suited models by capability (and by their historical win rate), asks several in parallel, an impartial judge keeps the best answer, a consensus score flags divergence, and a per-(task-type × model) scoreboard (`~/.codebuddy/fleet-model-performance.json`) learns which AI is best over time and biases future routing. Per-model timeout so a slow local model can't block. Flags: `-n/--count`, `--models`, `--judge`, `--task-type`, `--no-consensus`, `--scoreboard`. Also in Telegram channels: send `council <task>` (the `/council` slash form is routed too).
- **Two-way voice over Telegram** — inbound voice notes transcribed locally (faster-whisper); replies optionally synthesized back as voice notes (Piper → ffmpeg OGG/Opus). Fully local, `$0`; degrades to text when engines are absent.
- **Image / artifact delivery** — the channel agent can generate charts/files and send them to the chat as photos (`TelegramClient.sendImageFile`, multipart `sendPhoto`); the handler detects image paths in replies and delivers them.
- **Remote tool-approval over messaging channels** — tools needing confirmation now ask `/approve <id>` / `/deny <id>` over Telegram (wires the previously-dormant `RemoteApprovalService` into `ConfirmationService`), so a non-interactive daemon asks the user instead of failing closed.
- **Per-bot personas + isolated memory** — run multiple bots from one process, each with its own system prompt/model and its own conversation history + `remember` memory (`~/.codebuddy/bots/<botId>/`).
- **Conversation persistence** — channel conversations restore from disk on a cold agent and save after each turn (survive daemon restarts), via a per-chat cached agent.
- Channel providers may now be `chatgpt-oauth` and `gemini-cli` (flat-fee subscription brains); opt-in Code Explorer nudge + `code-explorer` safe-listing.

### Changed
- MCP deferred-schema threshold is configurable via `CODEBUDDY_MCP_DEFER_THRESHOLD` (deferred param-less stubs were skipped by some models).

### Fixed
- **Cowork ne partage plus le contexte privé du moteur avec Lisa sur Telegram.** Le texte visible
  et un résumé fixe des catégories de pièces jointes forment désormais un tour canonique distinct
  du prompt enrichi utilisé localement par le moteur. Chemins, noms, types MIME, base64, extraits de
  fichiers, mémoire projet et contexte ICM ne sont plus recopiés automatiquement dans le tour
  utilisateur partagé ; les anciens événements Cowork enrichis sont ignorés à la lecture et le
  prompt complet n'est plus écrit dans les logs.
- **Cowork Media Library no longer crashes on a stale Vite chunk.** Every named lazy import now
  tolerates the one `undefined` resolution produced while `vite:preloadError` triggers its bounded
  renderer reload, preventing `Cannot read properties of undefined (reading 'MediaLibraryView')`.
- **HTTP and WebSocket turns now abort and isolate cleanly.** Anonymous HTTP requests no longer
  pollute the session LRU or disk recovery, failed turns roll back and invalidate the shared agent,
  cwd and mutable context are session-confined, and HTTP/desktop WebSocket stop/close/error events
  abort the active provider iterator without emitting a late partial answer.
- **MCP init no longer hangs on one unresponsive server** — `ensureServersInitialized` wraps each server in a per-server timeout (`CODEBUDDY_MCP_INIT_TIMEOUT_MS`, default 15s); previously a single hung server blocked _all_ MCP tools from loading.
- Telegram channel starts from `channels.json` / server intake (correct `token` field); the channel agent is provider-agnostic + context-adaptive (minimal prompt + RAG tools) instead of the legacy ~73KB prompt.

---

## [1.2.0] — 2026-06-18

Post-1.0 work tracked in the V1.1 roadmap: OpenAPI spec (WS8-T2),
GitNexus integration (WS2), central Policy Engine + PII lint (WS5). See
the private handover repository's proposals and the V1.x roadmap section of
[`docs/fleet-guide.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fleet-guide.md).

### Added — Multi-LLM registry: list, auto-failover & ensemble (2026-06-18)

- **`buddy llm`** — lists the LLMs you're actually logged into (ChatGPT OAuth,
  xAI/Grok OAuth, env keys, reachable local Ollama/LM Studio), which is primary,
  and the failover order.
- **Auto-failover across your live logins** — `[llm] enabled` /
  `CODEBUDDY_LLM_FAILOVER=1` auto-populates the client's cross-provider fallback
  list from the registry, so a failing primary transparently continues on the next
  active LLM. Resilience order by default (capable/subscription first, local last);
  also `free-first` / `manual`. **OFF by default** — single-provider behavior is
  unchanged. Reuses the existing `chatWithProviderFallback` loop — no new failover
  logic.
- **`buddy llm ensemble|consensus|race <prompt>`** — run several active LLMs at once
  and aggregate (wires the previously-orphaned `ParallelExecutor`); shows each
  model's own answer plus the synthesis.
- Proven live (`$0`): primary Grok 404 → auto-failover → ChatGPT answered; and
  ChatGPT + Grok + Ollama answered one prompt together, synthesized at 100%.

### Added — xAI / Grok subscription login at runtime (2026-06-18)

- **`buddy login xai`** now works end to end: the runtime consumes the stored OAuth
  token (`getValidXaiAccessToken`) in provider detection, so `buddy -p` routes to
  Grok on `api.x.ai/v1` with **no API key** (flat-fee SuperGrok plan). Default model
  `grok-4-latest`; ChatGPT / `GROK_API_KEY` still take precedence, and xAI only
  overrides when its token actually resolves (a stale login never strands a working
  provider). Proven live on a real SuperGrok plan.

### Fixed (2026-06-18)

- **bash / reason tools** — a malformed tool call with no `command` / `problem`
  (common from weaker local models) used to crash on `.trim()` / `.length`; now a
  clear, recoverable error so auto-repair can re-prompt.
- **Onboarding** — the Cowork wizard rendered a literal `{{appName}}` (i18n
  interpolation), and local-provider setup now uses the actually-installed model.
- **MCTS** — `findBestSolution` could return `null` even with a scored node; falls
  back to the best non-pruned derived node.

### Added — computer use, vision & Screenpipe (2026-06-14)

- **`camera_analyze` tool** — captures a webcam frame (`captureCameraSnapshot`,
  ffmpeg/v4l2) and returns a natural-language description from a local vision
  model (default `ollama/gemma4:12b` via the Ollama `/v1` endpoint). Closes the
  loop past `camera_snapshot` (PNG-only) and `vision_analyze` (local metadata/OCR
  only). Validated against a real Logitech BRIO + gemma4.
- **Desktop automation over MCP** — `CodeBuddyMCPServer` now exposes the
  desktop-automation stack as MCP tools: `desktop_screenshot` and
  `desktop_snapshot` (accessibility/AT-SPI element enumeration) are read-only and
  always exposed; `desktop_click` / `desktop_move_mouse` / `desktop_type` /
  `desktop_key` actuate the real desktop and are **gated behind
  `CODEBUDDY_MCP_DESKTOP_CONTROL=1`** (fail-closed). Cross-platform "computer use"
  backed by Code Buddy's own validated stack rather than a Windows-only framework.
- **Screenpipe `screen_memory`** — the client now sends an optional
  `Authorization: Bearer` header (`SCREENPIPE_API_KEY`) required by recent
  Screenpipe `/search`; validated end-to-end (real OCR recall). See
  [`docs/screen-capture-and-ai.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/screen-capture-and-ai.md).

### Added — real channel transports (2026-06-14)

- **irc / nostr / mattermost / nextcloud-talk** were in-process stubs (their
  `start()` only flipped a flag). They now have **real network transports**, each
  wired to the shared `ReconnectionManager` (exponential backoff + jitter) and
  proven against a local loopback mock server:
  - **irc** — TCP/TLS client (RFC 1459/2812 subset): 001-gated registration,
    PING/PONG, PRIVMSG parsing, JOIN/QUIT, reconnect on drop.
  - **nostr** — WebSocket relay client (NIP-01 REQ/EVENT), per-relay reconnect.
    `send()` builds a real unsigned kind-1 event but returns an honest error
    (publishing needs a Schnorr signer).
  - **mattermost** — WebSocket event stream (`/api/v4/websocket`,
    `authentication_challenge` → `hello`, `posted`-event parse) + REST
    `POST /api/v4/posts` for outbound; bounded auth-handshake timeout.
  - **nextcloud-talk** — HTTP long-poll (Spreed chat API) + REST send.
- **feishu/Lark** — refused to fake the proprietary Lark long-connection
  (Protobuf framing, SDK-only): implemented real REST outbound
  (`tenant_access_token` → `im/v1/messages`) and made `connect()` honest
  (`inbound: lark-sdk-required`). Live inbound needs `@larksuiteoapi/node-sdk`.
- Live multi-platform delivery still requires each platform's tokens/accounts.

### Fixed (2026-06-14)

- **camofox** — reworked from the wrong Chrome-CDP assumption to the correct
  `camoufox server` + `playwright.firefox.connect()` path (Camoufox is Firefox,
  not Chrome). Validated end-to-end (real page round-trip) at the repo-pinned
  Playwright 1.58.2.
- **desktop-automation (Linux)** — `createNativeProvider` now prefers
  `NutJsProvider` when xdotool/xclip/wmctrl are absent (and registers it under the
  `native` key) instead of silently falling back to the mock provider; fixed an
  ImageMagick `import` headless hang (`-window root`) and an AT-SPI interpreter
  probe that cached a transient timeout permanently.
- **OpenClaw migrator (security)** — all archive review slices are now written
  owner-only (`0600`) and the pre-migration backup root is `0700` (it aggregates
  device credentials + tokens).
- **transport hardening** — fixed a mattermost connect-hang (no auth timeout), an
  IRC unbounded line-buffer (OOM), and a `camera_analyze` body-read that ran
  outside its abort timeout.
- **runtime SSH** lifecycle validated on localhost (real `ssh` round-trips).

### Added — more local gap closures (2026-06-14)

- **Nostr publishing** — real BIP-340 Schnorr signing (`@noble/curves`): `send()`
  now signs and publishes a real kind-1 event and awaits the relay `OK` ack
  (sign→verify round-trip tested). nsec/hex secret keys supported.
- **Browser Use — local execution** — when no managed key/gateway is set, the
  runner now drives a _local_ `browser-use` (pip) + local Ollama + Chromium
  (installed and validated end-to-end here). The managed gateway stays optional.
- **Mobile-supervision HTTPS** — optional TLS for the server that hosts
  `/api/mobile` (`CODEBUDDY_HTTPS=1` + `CODEBUDDY_TLS_CERT`/`CODEBUDDY_TLS_KEY`,
  or an `openssl` dev self-signed cert) via Node built-ins; HTTP default and the
  dispatch product-gate unchanged.
- **Feishu/Lark real-time inbound** — wired to the official
  `@larksuiteoapi/node-sdk` WSClient via an _optional_ runtime import (not a core
  dependency); degrades to the honest send-only state when the SDK is absent.

> Parity vs Hermes Agent / OpenClaw: **15 covered / 4 covered-partial / 1 partial
> / 0 gap** — see [`docs/hermes-openclaw-parity.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/hermes-openclaw-parity.md).

## [1.1.0] — 2026-06-11

### Added — `/goal` Ralph loop, parité Hermes Agent (2026-06-11)

- **`/goal <text>`** — standing goal with judge-gated auto-continue
  (1:1 port of Hermes Agent's goal system, `hermes_cli/goals.py`).
  After each turn an auxiliary LLM judge replies
  `{"done": bool, "reason": str}`; on `continue` a plain user-role
  continuation prompt is auto-submitted (no system-prompt mutation,
  prompt cache intact) until the goal is done, the turn budget is
  exhausted (default 20), the user pauses/clears it, or Esc interrupts
  (auto-pause). Subcommands: `status | pause | resume | clear`
  (aliases `stop`, `done`). A real user message mid-loop preempts the
  continuation; the judge then evaluates after that turn.
- **`/subgoal <text>`** — numbered acceptance criteria added mid-loop
  (`remove <n>`, `clear`, bare to list); the judge then requires
  specific evidence for every criterion.
- **Robustness** — judge is fail-open (transport errors → continue);
  3 consecutive unparseable judge replies auto-pause with a config
  hint; per-session persistence under `~/.codebuddy/goals/` survives
  `--resume`/`--continue` (cleared goals keep an audit tombstone).
- **Config** — `goals.{maxTurns,judgeModel,judgeMaxTokens,judgeTimeoutMs}`
  in `settings.json`; env `CODEBUDDY_GOAL_MAX_TURNS`,
  `CODEBUDDY_GOAL_JUDGE_MODEL` (route the judge to a free local model).
  New module `src/goals/`.
- **`buddy goal "<text>"`** — headless Ralph loop: runs the full agent
  (tools included) in-process, judge-gated continuation until done
  (exit 0) or paused (exit 1). `--max-turns`, `--judge-model`, `-m`.
- **Colab board goal-mode** (Hermes kanban goal-mode parity) —
  `buddy fleet tasks add --goal-mode [--goal-max-turns N]`: the
  autonomous worker's successful attempt must now pass the judge
  (acceptanceCriteria become strict numbered criteria); "continue"
  re-opens the task with a continuation nudge (persisted turn budget,
  default 5); budget exhausted → task **blocked for human review**
  instead of spinning. Judge "continue" never escalates the model
  ladder. New tick outcomes `goal_continue` / `goal_blocked`.
- **Peer-session goal parity** (Hermes gateway semantics) —
  `peer.chat-session.goal` RPC (set/status/pause/resume/clear/
  subgoal-add/-list/-remove/-clear); after each `continue`/
  `continue-stream` the judge runs server-side and the response carries
  `goal: {status, verdict, reason, message, continuationPrompt?}` —
  the **caller drives the loop**. Setting a new goal while one is
  active is rejected (`GOAL_ACTIVE`). Goal state persists in the
  peer-session store (survives restarts, follows the session TTL);
  metadata-only `fleet:chat-session:goal` broadcasts.
- **Judge cost tracking** — every goal-judge call records its token
  usage in the session cost ledger (`getCostTracker().recordUsage`).
  ~115 tests across `tests/goals/`, `tests/commands/`, `tests/daemon/`,
  `tests/fleet/`.

### Added — WS3 « Mémoire & continuité du run » (2026-06-10)

The continuity workstream from the modernization plan, V1.1's first lot:

- **Session-end flush (WS3-T1)** — at session end Code Buddy writes
  `.codebuddy/HANDOFF.md` (last goal/state, files touched, heuristic
  open-risks list, resume pointers — sync-safe for exit handlers) and
  proposes review-gated lesson candidates from the transcript (approval
  stays human; approved lessons are re-injected per turn). Feature flag
  `SESSION_END_FLUSH` (default on), wired in dispose, headless (15 s
  cap) and interactive SIGINT/SIGTERM paths.
- **Periodic context snapshot (WS3-T2)** — `ContextManagerV2` snapshots
  long sessions every `CODEBUDDY_SNAPSHOT_INTERVAL_MIN` (45 min default)
  to `.codebuddy/context-snapshot.json` + `context_snapshot` run event.
- **Pause suggestion (WS3-T3)** — `SessionDurationMiddleware` (priority
  35): past `CODEBUDDY_SESSION_PAUSE_HOURS` (12 h default) it takes a
  fresh snapshot and suggests a clean pause + `buddy --continue`
  (warn-only, hourly cadence, `pause_suggested` run event).
- **Shared guard-rail** — new `redactSecrets()` in `fleet/privacy-lint`:
  every WS3 memory write is privacy-linted on full text _before_
  truncation; the lesson auto-proposer now drops candidates containing
  secret/PII material.

### Fixed — 1.0.0 validation campaign follow-ups (2026-06-10)

- **MCP stdio servers no longer leak stderr into the CLI** (`9a57b3d0`)
  — the SDK default (`stderr: 'inherit'`) let noisy MCP servers break
  the `--quiet`/pipeable-JSON headless contract; now piped and drained
  to the logger.
- **22 stale tests realigned** (`00f505b7`) — docs inventories after
  the readme rebranding, the OpenClaw WS fixture brought up to the
  a7354b11 paired-device handshake + 2026.6.x `node.pair.*` methods,
  Cowork demo/skills/parity assertions following the product.
- **QA report** (retiré de l'arbre public, `f05008ba`) — GA confirmed; open findings: Ollama `num_ctx` guard
  (V1.1), 9 machine-coupled tests to `skipIf` (V1.1).
- **Docs** — local-model agentic checklist in
  [`docs/providers.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/providers.md) (provider forcing, `qwen3*`
  tool support, Ollama `num_ctx`), FAQ updated to GA status.

---

## [1.0.0] — 2026-06-10 🎉

**General availability.** Multi-AI fleet hub (`peer.chat` +
`peer.chat-session.*` + `peer.tool.invoke`), the Cowork desktop GUI,
15 providers, ~30K tests. Everything below this heading up to
`[1.0.0-rc.1]` shipped between rc.1 and GA.

### V1 GA blockers closed (2026-06-10)

The three remaining GA audit blockers are done; what's left open
(OpenAPI spec, GitNexus integration, Lessons/Context Engine v2, Policy
Engine) is reclassified to the V1.1 roadmap and no longer blocks the tag.

- **WS8-T3 — DB migration e2e test** (`ae98e424`) —
  `tests/database/migration-e2e.test.ts` proves "upgrade an old install
  through all migrations cleanly" against the real better-sqlite3 layer:
  v1/v2 database files walked to the current `SCHEMA_VERSION` with data
  preserved, FTS rebuilt + triggers functional, fresh-install full
  chain, idempotent re-init; plus the legacy JSON→SQLite import
  end-to-end (dry-run, expired-cache skip, `deleteAfterMigration`
  renames, corrupted-file resilience).
- **WS8-T4 — Feishu webhook security fix** (`a2c2857e`) — the webhook
  signature was computed as HMAC-SHA256 keyed by the verification
  token; per the Lark Open Platform spec it is the plain SHA-256 of
  `timestamp + nonce + encrypt_key + body`, so every genuine Feishu
  request was rejected. Now spec-conform, decrypt-first (token check
  also covers encrypted events), timing-safe comparisons, fail-closed
  when no secret is configured, full-body debug dump removed from logs.
  10 tests cover the verification chain.
- **WS8-T1 — `docs/deployment.md`** (`3478fd9e`) — production guide:
  checklist (JWT fail-closed, CORS, trusted proxies), env-var
  reference, systemd units, Docker, Kubernetes manifests walkthrough,
  nginx WS upgrade, monitoring endpoints, upgrade/rollback procedure.

### Added — Gateway device pairing (OpenClaw/Hermes-style approval flow)

- **`DevicePairingStore`** (`src/gateway/device-pairing.ts`) — transport-agnostic
  pending → approve/reject → scoped-token registry modelled on OpenClaw's
  `~/.openclaw/devices/{paired,pending}.json` and Hermes' pairing. Tokens are
  minted once on approval and only their SHA-256 hash is persisted (plaintext
  never hits disk); list/get views are token-free; device files are written 0600.
- **Wired into the production gateway** (`src/server/websocket/handler.ts`) as an
  **opt-in gate** (`CODEBUDDY_GATEWAY_REQUIRE_PAIRING=true`, default off — the
  existing JWT/api-key auth paths are untouched). When enabled, a paired device
  authenticates with its scoped token; an unknown device is queued for approval
  (`PAIRING_PENDING`); an already-paired device with a bad token is rejected
  (`DEVICE_TOKEN_INVALID`) and never re-queued.
- **Operator CLI** `buddy gateway-pairing pending|list|approve|reject|revoke`
  (mirrors `openclaw devices …`). Approval prints the device token once.
- Verified end-to-end against the real `setupWebSocket` server (connect → pending
  → approve → authenticate → reject-bad-token). Unit + CLI tests included.

### Added — Gateway handshake: protocol negotiation + capability discovery

- The Code Buddy Gateway `connect` → `hello_ok` handshake now mirrors the strong
  patterns from the OpenClaw and Hermes gateways:
  - **Protocol-version negotiation** (`src/gateway/protocol.ts`): clients may send
    `minProtocolVersion`/`maxProtocolVersion` (the legacy single `protocolVersion` still
    works); the gateway negotiates against its supported range
    (`GATEWAY_MIN_PROTOCOL_VERSION..GATEWAY_MAX_PROTOCOL_VERSION`), returns the agreed
    `protocolVersion` + a `protocolCompatible` flag, and echoes its preferred version
    when there is no overlap (OpenClaw `minProtocol`/`maxProtocol` → `protocol`).
  - **Capability discovery**: `hello_ok.capabilities.methods` advertises the registered
    handler names so clients can discover what the gateway supports (OpenClaw
    `features.methods` / Hermes capability discovery).
  - **Server identity**: `hello_ok.server.{version,connId}` (OpenClaw `server.{version,connId}`).
  - **Honest pairing**: replaced the dead `paired: skipPairing ? true : true` no-op with a
    real `isPairedDevice()` seam + a `requirePairing` config flag (default off, fully
    backward compatible) so OpenClaw/Hermes-style pairing approval can be layered in later.
  - Pure, fully unit-tested negotiation/builder helpers (`tests/gateway/protocol.test.ts`).

### Added — Spec pipeline Commit 3 — `buddy spec next` (autonomous-runner bridge)

- **`buddy spec next`** — the execution end of the BMAD-inspired pipeline. Takes the
  next **approved** story and feeds it to the autonomous coding runner
  (`runAgenticCodingCell`). The story's runner-contract fields (`allowedPaths`,
  `verification`, `riskLevel`, filled by the Commit-2 sharding step) populate an
  `AgenticCodingTaskContract` directly — no translation step. Durable lineage
  **story → run → outcome**.
  - Transitions `approved → in_progress` (recording `runId`) **only after** the contract
    validates, so an insufficient story stays `approved`. Terminal mapping: `verified`
    → `completeStory` (verification = evidence); `blocked`/`validation_failed`/
    `verification_failed` → `blockStory`; scaffold-only (`ready`/`previewed`/`edited`)
    leaves it `in_progress` with an explicit next step — never a false completion. A
    thrown run is caught and blocks the story so it is never stranded `in_progress`.
  - `--fleet <none|read-only-help|delegated-slices>` lets the per-story coding agent
    delegate to fleet peers — collaboration compounds across the pipeline. Other flags:
    `--story`, `--allowed-path`, `--verify`, `--risk`, `--edit-proposal-file`, `--apply`,
    `--run-verification`, `--output`, `--dry-run`.
  - Runner lazy-imported (286KB, never inflates boot). Per-run artifacts under
    `.codebuddy/specs/<id>/runs/<runId>/` (`task.json` + `report.json`). 8 new tests.
  - Note: when `repo === cwd` the runner forces `riskLevel: high` (self-improvement
    guard), so in-repo `spec next` runs gate to scaffold/preview unless edits are
    explicitly supplied (`--edit-proposal-file --apply`) and the gate clears.
  - Completes the loop: **plan (multi-agent, gated) → approve → implement (autonomous,
    fleet-collaborative) → verify → done.**
  - **Launchable from Cowork:** an approved story's card gains **Preview** (`--dry-run`,
    shows the contract) and **Run ▸** buttons. The `spec.next` IPC shells out to the
    core CLI as a child process (`ELECTRON_RUN_AS_NODE`), buffers output, and reads the
    run result on exit — the CLI stays the source of truth and the main loop never
    blocks. Output + final status surface in the panel. 3 new Cowork tests.

### Added — Spec pipeline Commit 2 — `buddy spec plan` (agentic, phased, review-gated)

- **`buddy spec plan start / continue / status`** — the multi-agent planning layer
  of the BMAD-inspired spec pipeline. Specialist personas hand work off to each
  other (Analyst/PM draft the PRD → Architect designs `architecture.md` →
  Scrum-Master shards into draft stories), with a **human review gate between each
  phase**. State lives on the existing `SpecProject.phase` enum; each invocation
  advances exactly one phase, writes its artifact under
  `.codebuddy/specs/<id>/`, and exits for review.
  - `continue --by <reviewer>` reads the (possibly human-edited) artifact back from
    disk, records the approval (`SpecProject.planApprovals`), then runs the next
    persona. `--auto` on `start` chains every phase non-interactively but still
    requires `--by` (same gate, batched).
  - Sharded stories carry **runner-contract fields** (`allowedPaths`,
    `verification`, `riskLevel`) so the upcoming `buddy spec next` (Commit 3) can
    build an `AgenticCodingTaskContract` with no translation step.
  - Personas are LLM-agnostic (`src/spec/spec-planner.ts`, injected `SpecLlmCall`);
    the CLI (`src/commands/spec-plan.ts`) builds the provider from settings,
    mirroring `buddy flow`. Tolerant JSON parsing falls back to one coarse story so
    the command never hard-crashes on model output.
  - 19 new tests (store artifacts/approvals/story-fields, planner personas + parse
    fallback, CLI phase lifecycle). See [`docs/spec-pipeline.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/spec-pipeline.md).
  - **Administrable from Cowork:** the phase machine is extracted to a UI-agnostic
    core runner (`src/spec/spec-plan-runner.ts`) shared by the CLI and a new
    `spec.planStart` / `spec.planContinue` / `spec.planStatus` IPC. The Cowork
    SpecPanel gains a "Plan (agents)" section — start a plan from a goal, see the
    phase + artifact presence, and advance one phase with a reviewer — plus the new
    story contract fields (risk / paths / checks) on each card. LLM client built from
    Cowork config like the Fleet aggregator. 5 new Cowork IPC tests.

### Added — Fleet V1.3 partial (Phase d.23) — `peer.tool.invoke`

- **`peer.tool.invoke` + `peer.tool.invoke.stream`** — read-only remote
  tool invocation via the fleet WebSocket. A peer Code Buddy can ask
  another peer to execute a tightly-scoped read tool against THIS
  peer's filesystem and stream the result back. Pattern is OpenClaw
  `node.invoke` extended to tools.
  - V1 allowlist (hardcoded, override via env `CODEBUDDY_PEER_TOOL_ALLOWLIST`):
    `view_file`, `list_directory`, `search` (ripgrep). All three already
    carry `fleetSafe: true` in `src/tools/metadata.ts`.
  - **Three security gates**, in order: allowlist → registry `fleetSafe`
    flag → workspace root (every path arg is `realpath`'d and checked
    against `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT`). **Fail-closed when
    the workspace env is unset** so a misconfigured peer cannot
    accidentally expose `/`.
  - Streaming variant uses `ctx.emitChunk` → `peer:chunk` frames
    (16 KB chunks for `view_file`, line-by-line for `search`).
  - Anti-loop guards (`CODEBUDDY_PEER_MAX_DEPTH`, `CODEBUDDY_PEER_ROLE=leaf`)
    inherited from the dispatcher — no new wiring.
  - Audit log via `logger.info('[fleet] peer.tool.invoke', meta)` on
    every invocation (success and failure), with shape
    `{ event, from, traceId, depth, tool, stream, ok, error?, durationMs }`.
  - R4 audit hardening: `view_file` now reads only a capped prefix,
    `list_directory` caps entries and reports truncation, stream output
    is sanitized before live terminal display, and the WebSocket
    loopback path is covered by `tests/fleet/fleet-loopback-smoke.test.ts`.
  - Fleet provider routing now detects `/login chatgpt` OAuth credentials
    as `chatgpt-oauth`, advertises Codex subscription models at zero
    marginal cost, and lets `peer.chat` use the ChatGPT Codex Responses
    backend before falling back to paid API providers.
  - `list_peers({ includeCapabilities: true })` now enriches connected
    peers with `peer.describe` provider/model summaries so the LLM can
    choose between ChatGPT OAuth, Ollama, Gemini CLI, and paid APIs before
    calling `peer_delegate`.
  - New `route_peer` LLM tool wraps Fleet `TaskRouter`: it classifies a
    prompt, gathers peer capabilities via `peer.describe`, applies privacy
    and cost/latency constraints, and returns the recommended peer/model
    plus a ready `peer_delegate` next call.
  - New `/fleet route <prompt>` command exposes the same router to the
    human CLI, with privacy/cost/latency/context filters, `--json`, and
    `--delegate` for a one-shot routed `peer.chat` call.
  - New `/fleet describe [peer]` command wraps `peer.describe` with a
    compact human summary plus `--json` for scripts.
  - Reprise operator checklists added under `docs/reprise/` for CLI
    smoke validation and the minimal Fleet scenario for operators to replay.
  - New module `src/fleet/peer-tool-bridge.ts` (~280 LOC,
    standalone executors using `fs/promises` + `@vscode/ripgrep`).
    18 unit tests in `tests/server/peer-tool-bridge.test.ts`.
  - Client convenience: `FleetListener.invokeTool(name, args, opts)` +
    `invokeToolStream(name, args, onChunk, opts)`.
  - Wired alongside `peer-chat-bridge` in `src/server/index.ts`.
  - Docs: [`docs/fleet-guide.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fleet-guide.md) — section
    "`peer.tool.invoke` + `peer.tool.invoke.stream` — Phase (d).23 / V1.3".
  - Out of scope for V1 (kept for future phases): mutating tools
    (Edit/Write/Bash) — require explicit per-call approval; permission
    modes on the peer side; multi-workspace; cancellation cross-WS;
    JWT scope `peer:tool:invoke`; MCP-tool exposure.
  - **Behavior note** — the bridge is wired unconditionally on every
    `buddy server` start (no env feature flag). Safe by fail-closed
    default: with no `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT` set, every
    invocation rejects with `PEER_WORKSPACE_NOT_CONFIGURED` and
    nothing else changes. Existing deployments need no migration.
  - **Test coverage scope** — unit tests dispatch directly via
    `dispatchPeerRequest`, while `tests/fleet/fleet-loopback-smoke.test.ts`
    starts a real Gateway WebSocket server and exercises `/fleet tool`
    over the loopback transport in both buffered and streamed modes.
    Cross-host E2E with a real remote fleet gateway remains the
    intended Phase 2-3 follow-up.

### Added — Fleet V1.2 (Phase d.21)

- **`peer.chat-session.start/.continue/.end`** — multi-turn
  conversations between fleet peers, with state held in-memory on the
  peer that hosts the LLM client. Where `peer.chat` (d.15) is a
  stateless one-shot, this trio lets a caller open a session, append
  turns that build on prior context, and close it explicitly.
  - Idle TTL 30 min (override via `CODEBUDDY_PEER_SESSION_IDLE_MS`),
    reset on each `continue`. Opportunistic GC — no setInterval timer.
  - Concurrent `continue` calls on the same sessionId serialise FIFO
    via per-session promise chains so assistant messages can't
    interleave on shared history.
  - Failed turns roll back the user message they appended, so a
    retry stays consistent with what the model has actually seen.
  - Error codes: `SESSION_NOT_FOUND`, `SESSION_EXPIRED`,
    `CLIENT_UNAVAILABLE`. `traceId` echoed in every response.
  - New module `src/fleet/peer-session-bridge.ts` (~250 LOC),
    17 unit tests in `tests/fleet/peer-session-bridge.test.ts`.
  - Wired alongside `peer-chat-bridge` in `src/server/index.ts`.
  - Docs: [`docs/fleet-guide.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fleet-guide.md) — section
    "`peer.chat-session.*` V1.2 (Phase d.21)".
  - Limitations carried into V1.3: no tools (separate
    `peer.tool.invoke` design), no cross-restart durability
    (saga-store backing is a possible follow-up).

### Added — Fleet V1.2.1 (`/fleet chat` slash helper)

- **`/fleet chat start|say|end|list`** — UX wrapper around
  `peer.chat-session.*` so users don't have to copy `sessionId` between
  turns. Aliases default to `<peer>-1`, `<peer>-2`, … and can be set
  with `--name <alias>`. The "active" session resolves to the unique
  one when there's only one open, or to the last `start` otherwise;
  `--session <alias>` overrides on `say`/`end`.
  - Errors propagate cleanly from the server: `SESSION_NOT_FOUND` /
    `SESSION_EXPIRED` purge the local handle so the user sees the error
    once and can restart cleanly.
  - `/fleet stop <peer>` and `/fleet stop --all` auto-purge any chat
    sessions tied to the peer being closed (server-side will TTL out).
  - Implementation in `src/commands/handlers/fleet-handler.ts` (~280
    LOC for the new sub-action + state). 18 unit tests in
    `tests/fleet/fleet-chat-helper.test.ts`.

### Added — /fleet history --type + --json

- **`--type <glob>`** — filter the rendered history by event-type
  pattern (e.g. `fleet:agent:tool*` or `fleet:peer:*`). The glob
  supports `*` only; everything else is escaped, so it's safe with
  literal `:` in event names. The filter operates on the in-memory
  ring after the size cap so older filtered-out events don't get
  hidden.
- **`--json`** — emit the rendered slice as a JSON array (one object
  per event with `peer`, `at`, `type`, `hostname`, `agentId`,
  `payload`). Lets `/fleet history --json | jq` workflows feed into
  external tooling. Empty result becomes `[]` (no header), which is
  what jq users expect.
- Both flags combine cleanly. New `compileTypeFilter()` helper in
  `src/commands/handlers/fleet-handler.ts` converts the glob to a
  RegExp anchored at both ends. 5 new tests in
  `tests/fleet/fleet-handler.test.ts`.

### Added — /fleet status --with-sessions

- New flag on `/fleet status` that fans out `peer.chat-session.list`
  to every connected peer in parallel (5 s timeout each) and prints
  the open sessions inline under each peer block. Slow peers don't
  serialise the command — total elapsed ≈ max(per-peer latency), not
  sum.
- Output per peer block adds either `Chat sessions (N):` with one
  line per session (sessionId, turn count, idle, model), `Chat
  sessions: (none open on this peer)`, or `Chat sessions:
  (unreachable — <error>)` when the RPC failed (timeout, peer dropped
  the method, etc.).
- 5 new tests in `tests/fleet/fleet-chat-helper.test.ts` covering
  baseline `/fleet status` unchanged, populated session list, empty
  list, unreachable peer, and parallelism (slow + fast peer total
  near max not sum).

### Added — Fleet peer.chat-session.list

- **Read-only snapshot RPC** — `peer.chat-session.list` returns the
  in-memory sessions on a peer with metadata only: `sessionId`,
  `turnCount`, `model?`, `ageMs`, `idleMs`, `expiresInMs`. Useful for
  `/fleet status --with-sessions` and external monitors that want to
  know which conversations are open without sniffing content.
- **Privacy guarantee**: a test asserts the response NEVER contains
  the words `systemPrompt`, `messages`, or `content`, and NEVER
  exposes the actual prompt / assistant text the session is carrying.
- Calls `purgeExpired` before returning so callers never see ghosts.
- 5 new tests in `tests/fleet/peer-session-bridge.test.ts` covering
  empty state, multi-session metadata, privacy assertion, idle-purge
  before report, and `traceId` echo.

### Added — Fleet peer.chat-session.continue-stream

- **Streaming variant of `peer.chat-session.continue`** — mirrors the
  Phase d.19 `peer.chat-stream` pattern but reuses the session's
  multi-turn history. Each assistant delta is pushed via
  `ctx.emitChunk`; the final response carries the aggregated text +
  usage so transports without streaming support still get a usable
  answer. Same FIFO serialisation per session and same persistence /
  observability hooks as the non-streaming `continue`.
- Error handling: if the stream throws before producing any delta the
  user message is rolled back (consistent with `continue`); if some
  text was emitted before the error, it's persisted as the assistant
  message so the next turn sees what the model already said.
- 9 new bridge tests in `tests/fleet/peer-session-bridge.test.ts`
  covering delta forwarding, no-transport aggregation, multi-turn
  history accumulation across streaming + non-streaming, missing
  params, server errors with zero / partial deltas, and the
  `fleet:chat-session:turn` event.

### Added — Fleet privacy-lint PII patterns

- **SSN, IBAN, phone, credit-card detection** added to
  `src/fleet/privacy-lint.ts`. The router now flags prompts containing
  US Social Security numbers (with the SSA-reserved prefix block
  list), IBANs (FR/DE/etc., with or without space grouping), phone
  numbers (E.164 international + French national format), and credit
  card numbers (Visa/MC/Amex/Discover/JCB/Diners) validated through a
  Luhn checksum to keep false positives down.
- `pii-ssn` and `pii-credit-card` are high-confidence; `pii-iban` and
  `pii-phone` are low-confidence (caller decides whether to block or
  just downgrade `privacyTag` to `'sensitive'`).
- 10 new unit tests in `tests/fleet/privacy-lint.test.ts` covering
  positive cases, SSN reserved prefixes, Luhn rejection, and
  no-false-positive on benign sentences with numbers.

### Added — Fleet V1.2-saga + observability (Phase d.22)

- **Cross-restart session durability** — `peer.chat-session.*` state
  now persists to `~/.codebuddy/peer-sessions/<sessionId>.json` using
  the same lockfile + atomic-rename pattern as the saga store. On
  peer restart, sessions younger than `CODEBUDDY_PEER_SESSION_IDLE_MS`
  are re-hydrated before the RPC methods are registered; older
  entries are purged. Closes the V1.2 limitation explicitly deferred
  in the previous release.
  - New module `src/fleet/peer-session-store.ts` (~180 LOC) with
    `save / load / loadAll / delete / purgeExpired` and a
    test-injectable singleton (`_setPeerSessionStoreForTests`).
  - 14 unit tests in `tests/fleet/peer-session-store.test.ts`
    (round-trip, atomic write, corrupt-file resilience, TTL purge).
  - `wirePeerSessionBridge` is now `async`; the boot path in
    `src/server/index.ts` was updated accordingly.
- **`fleet:chat-session:*` observability events** — start / turn / end
  emitted on the fleet bus so `/fleet listen` consumers and
  `/fleet history` see chat-session activity.
  - `fleet:chat-session:start` carries `{ sessionId, model? }`.
  - `fleet:chat-session:turn` carries `{ sessionId, turnCount,
    elapsedMs, usage }`.
  - `fleet:chat-session:end` carries `{ sessionId, reason: 'end' |
    'expired' }` (so listeners distinguish explicit close vs TTL
    purge).
  - **Privacy guard**: payloads are metadata only — no prompt content,
    no assistant text, no system prompt. A unit test scans the
    aggregated payload blob for the words `prompt` / `messages` /
    `content` and the actual conversation strings to enforce this.
  - 3 new event types + wrappers in
    `src/server/websocket/fleet-bridge.ts`.
- 10 new unit tests in `tests/fleet/peer-session-bridge.test.ts`
  (hydrate at wire, persist on start/continue/end, history replay
  after restart, all 4 event paths, privacy assertion).

---

## [1.0.0-rc.8] — 2026-05-09 (afternoon)

**Cowork hardening session** — eight commits aimed at making the
end-to-end experience trustworthy after the rc.7 ship. Highlights:

### Fixed — critical regression

- **Dual-`mainWindow` bug** (commit `751f7eb6`). `cowork/src/main/index.ts`
  and `cowork/src/main/window-management.ts` each kept their own
  `let mainWindow: BrowserWindow | null = null`. Only the former was
  ever set; the latter's `getMainWindow()` (used by
  `ipc-main-bridge.ts:sendToRenderer()`) always returned `null`, so
  every IPC push from main to renderer (`stream.message`,
  `session.status`, `trace.step`, …) was silently dropped. The chat
  UI froze on "processing" forever; the only recovery was clicking
  "Repair transcript" which re-fetched messages over a different
  channel. Fixed by exporting `setMainWindow()` from
  `window-management.ts` and calling it after the BrowserWindow is
  created. The bridge now emits an error log if a future regression
  reintroduces the same shape.

### Fixed — server lifecycle

- **`@phuetz/ai-providers` inlined** (commit `5757b197`) into
  `src/providers/_shared/`. The workspace symlink was a footgun on
  any host that didn't have the sibling repo cloned (e.g. fresh
  Hub Linux): `loadCoreModule('tools/registry/index.js')` failed
  silently because `utils/retry.js` couldn't resolve the import.
- **Core DB initialization before startServer** (commit `cc2d2260`).
  `ServerBridge.start()` now calls `getDatabaseManager().initialize()`
  before `startServer()` so `/api/health.checks.database` doesn't
  return 'error' on first boot.
- **Runtime JWT_SECRET fallback**. Auth middleware throws at
  module-load under `NODE_ENV=production` if the env var is missing.
  ServerBridge mints a 64-byte hex secret at boot if none is
  persisted (single-user fallback; tokens don't survive a Cowork
  restart unless the user persists a secret in Settings → Server).
- **`health.checkApi` accepts every provider** (commit `cc2d2260`).
  The original check returned 'error' for any user not setting
  `GROK_API_KEY`. Now accepts `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`,
  `GEMINI_API_KEY`, `XAI_API_KEY`, or any loopback `OPENAI_BASE_URL`
  (Ollama / LM Studio).

### Added — UX

- **Live API heartbeat monitor** (commit `f14cc8c4`). `/api/health.apiHeartbeat`
  now shows real `lastCheck` + `latencyMs` + status. A 30 s probe
  loop in `src/server/heartbeat-monitor.ts` pings the configured
  provider and stamps `updateApiHeartbeat`.
- **Settings → Embedded server** (commit `b7ca5fb4`). New
  `SettingsServer.tsx` lets users configure port, host, websocket,
  and a persistent JWT secret. Apply triggers a stop/start cycle.
- **Cold-start indicator + elapsed counter** (commit `0765e3e9`).
  The "processing" spinner now shows live elapsed seconds and an
  italic sub-line at 5 s+ ("Loading model or generating thinking")
  - a warning at 30 s+ ("Cold start in progress"). Particularly
  useful with Ollama qwen3.6:35b which routinely takes 60–120 s on
  first run.
- **Help icon (?) in titlebar** + keyboard shortcuts dialog rewrite
  (commits `e419862a`, `cbaeada9`). 24 shortcuts across 6 sections
  with autofocus search, filter, and platform-aware glyphs (⌘/⌥/⇧).
- **Power button (⏻) in titlebar** (commit `45c4bb60`). Toggles the
  embedded HTTP server; visual indicator shows running/stopped/error.
- **Tool selector V2 in WorkflowEditor** (commit `4094d60b`).
  Combobox with autofocus search, grouping by category, keyboard
  navigation, and inline descriptions.
- **ApprovalDialog enriched** (commit `59859753`). When a workflow
  approval payload includes the upcoming tool name + JSON input, the
  dialog renders a preview and flags destructive patterns
  (rm -r[Rf], chmod 777, eval, sudo, mkfs, fork bomb, curl|bash,
  `git push --force`, DROP DATABASE, …).
- **Hooks `agent` dry-run** (commit `f5629cdc`). The last mock branch
  in `hooks-bridge.ts:test()` is closed: `agent` handlers now spawn
  a real sub-agent via `dryRunSubAgent()` with a 10 s timeout.

### Added — docs

- `cowork/docs/architecture.md` — mermaid diagram of main/preload/
  renderer + bridges + core, listing every IPC namespace, persistent
  state path, and the dual-mainWindow regression.
- `cowork/docs/dev-linux.md` — iterative dev loop on Linux: skip
  `npm run build`, use `npx vite build` (~30 s), boot Electron with
  `--no-sandbox --disable-gpu`, electron-rebuild instructions, and
  common gotcha table.

### Tests

- 12 hooks dry-run cases (3 command + 5 http + 4 prompt + 3 agent).
- Cowork E2E smoke driven via CDP confirmed all chat + workflow
  paths in real Electron after the mainWindow fix.

---

## [1.0.0-rc.7] — 2026-05-09

**Cowork visual workflows now executable** — closes the gap identified
by the Cowork audit (`journal/hub-ubuntu-grok-cli.md`). The
WorkflowEditor saved DAGs but the runtime was a noop. Now wraps the
core `Orchestrator` (`src/orchestration/orchestrator.ts`) with a
4-agent pool that fulfils tool/approval steps. Validated end-to-end
through Electron on Linux + DISPLAY=:10.0 + CDP-driven test injection.

### Added — Cowork (workflow execution)

- **WorkflowEditor V1 execution** (`cowork/src/main/workflows/`):
  - `workflow-bridge.ts` (rewrite, ~440 LOC) — replaces the previous
    `WorkflowEngine` wrapper that mapped every tool node to `noop`.
    Now compiles the visual DAG, registers a 4-agent worker pool
    against the core `Orchestrator`, dispatches `task_assigned`
    events to a `CoworkToolAgent`. Two runtime bugs caught by an
    advisor pass and fixed before ship: the `processQueue` deadlock
    after `queueTask` (fixed via `task_created` listener +
    `queueMicrotask`), and the listener-order issue where the
    `workflow_started` global handler fired before the run-scoped
    capture handler had populated the instanceId↔workflowId map
    (fixed via `prependListener`).
  - `dag-compiler.ts` (new, ~280 LOC) — Kahn topo-sort + automatic
    branch detection for `parallel` (≥2 outgoing edges) and
    `condition` (true/false labelled edges).
  - `cowork-tool-agent.ts` (new, ~180 LOC) — fulfils `tool_invoke`
    (delegates to `FormalToolRegistry.execute`) and `approval_wait`
    (suspends until renderer signals via `workflow.approve` IPC,
    with configurable timeout).
  - `ApprovalDialog.tsx` (new, ~95 LOC) — modal driven by
    `pendingApprovals[0]` from the store, with countdown timer +
    Approve/Reject buttons.
  - `WorkflowEditor.tsx` Inspector enriched: per-node-type config
    (tool: dropdown of toolName + JSON input ; condition: expression ;
    approval: message + timeout). Runtime overlay: each node's
    stroke colours by status (running = pulsing blue, completed =
    green, failed = red).

- **WorkflowEditor V0.5 — loop nodes + convergence** (commit
  `2dd2d987`):
  - New `WorkflowNodeType = 'loop'` with `body` + `exit` outgoing
    edges; iteration is delegated to the core engine. Documented
    one-tick lag in the README + integration test.
  - `parallel` and `condition` blocks can now rejoin on a shared
    "join" node before continuing the main chain. The
    `findJoinTarget` helper validates branches all converge on the
    same node (or all flow to `end`); heterogeneous topologies throw
    `CompilationError`.

- **`registerBuiltinTools(registry)` export in
  `src/tools/registry/index.ts`** (commit `6c5e39f6`) — synchronous
  counterpart of `createAllToolsAsync()` that does NOT initialize
  MCP. Called by `WorkflowBridge.ensureOrchestrator()` so visual
  workflow tool nodes find their tools (the registry singleton was
  empty when accessed from outside a CodeBuddyAgent session).

### Added — Cowork (Hooks dry-run)

- **HTTP hook dry-run** (`cowork/src/main/hooks/hooks-bridge.ts`):
  `test()` now POSTs a synthetic body (`{tool:'sample',
  event:'PreToolUse', dryRun:true, cwd}`) with header
  `X-CodeBuddy-Hook-DryRun: 1`, AbortController-driven timeout, body
  capped at 64 KB, user-supplied `handler.headers` forwarded. The
  Test button in `SettingsHooks.tsx` now appears for both `command`
  and `http` types.

### Added — Server (cherry-pick from `feat/face-memory-cowork`)

- **Channel-A2A bridge** (`src/server/channel-a2a-bridge.ts`, 220 LOC,
  cherry-pick `f3b9b984`) — auto-loads channels from
  `.codebuddy/channels.json` and forwards inbound messages to the
  A2A router via HTTP self-call. Replaces the standalone
  `scripts/telegram_a2a_spoke.py` wrapper.

### Added — Cowork (presence)

- **Buffalo_S downloader scripts** (`cowork/scripts/download-buffalo-s.{ps1,sh}`,
  cherry-pick `15e1e9f8`) — idempotent CLI installers for the
  ArcFace ONNX model, complementing the in-app
  `ModelInstallDialog`. README rewritten to document all three
  install paths (in-app dialog, helper scripts, manual file picker).

### Tests

- **34 new Vitest cases** for the workflow pipeline:
  - 15 dag-compiler (linear, parallel, conditional, approval, loop,
    convergence + all rejection paths)
  - 8 cowork-tool-agent (tool_invoke, approval_wait lifecycle)
  - 6 workflow-bridge integration with a real `Orchestrator` core
    (covers the deadlock + listener-order regressions, V0.5 loop
    3-iter, V0.5 parallel-join)
  - 5 hooks-bridge HTTP dry-run (200, 404, timeout, invalid URL,
    custom headers)
- **9 new server/channel-a2a-bridge tests** (cherry-picked).

### Notes

- `rc.7` is **not tagged in this commit** — `release.yml` triggers on
  `v*` and would publish the _root_ package (`@phuetz/code-buddy`),
  not Cowork. To release Cowork separately, either narrow the trigger
  in `release.yml` to `v*-cowork` or publish manually from the cowork
  workspace.

---

## [1.0.0-rc.6] — 2026-05-08

**Sixth release candidate** — multi-Claude fleet activation +
embodiment closure + V0.5 multi-agent enforcement. Eleven features
shipped over the May 7-8 session, organised in three stacked branches.

### Added — Cowork (face memory + UX)

- **Presence V0.5 — live titlebar identity** (`cowork/src/renderer/components/PresenceIndicator.tsx`).
  Main-process `PresenceBridge` events (`presence:detected/left/unknown/enrolled`)
  forwarded to the renderer via a new `presence:event` IPC channel. Zustand
  slice `currentPresence` drives a live "🟢 👋 {name} ({pct}%)" badge,
  unknown-face badge, and enrolled-count fallback.

- **Presence V0.6 — proactive greeting toast**. PresenceService tracks
  `lastGreetedPersonId`; first detection of a new person fires
  `addNotification({ title: '👋 Bonjour', body: '{name} est devant la caméra.' })`.
  Reset on `presence:left` so returning persons get re-greeted. Reset on
  service `stop()`.

- **Auto-download Buffalo_S UX** — `EnrollmentDialog` probes
  `presence.hasModel()` at open; if missing, opens `ModelInstallDialog`
  before taking the camera. The reactive fallback at the encode call
  site stays as a safety net.

- **OrchestratorLauncher wiring** (Phase d.17 frontend) — modal trigger
  for the multi-agent orchestrator, surfaced via the Sparkles button
  in Titlebar and Cmd/Ctrl+Shift+M.

### Added — Fleet & multi-AI orchestration (Phases (d).17 → (d).20)

- **Phase (d).17 — `peer_delegate` + `list_peers` LLM tools**. Two new
  tool-registry entries that let the LLM autonomously delegate a
  one-shot question to a connected fleet peer Code Buddy and read the
  response back in its tool result. Wraps `peer.chat` (Phase d.15).
  Anti-loop guards: `CODEBUDDY_PEER_ROLE=leaf` refusal, per-turn cap
  (default 5, env `CODEBUDDY_PEER_DELEGATE_MAX_PER_TURN`), depth cap
  via existing `MAX_DEPTH_EXCEEDED`. `<fleet>` system-prompt nudge
  injected when peer count > 0 (zero tokens otherwise). Refacto:
  `activeListeners` Map promoted to `src/fleet/fleet-registry.ts`
  singleton (17 references migrated, 43/43 fleet-handler regression
  tests intact). 28 new tests.

- **Phase (d).18 — Autonomous Fleet Protocol v0.1 (native TS port)**.
  `src/agent/autonomous/{fleet-task-types,fleet-tick-handler}.ts`
  ports the operational python wrapper
  the private handover repository's `heartbeat_tick.py` (proven over 6 cycles
  on 2026-05-02). Pull → FLEET_PAUSE check → pickTask (priority
  cascade, critical SKIPPED for autonomous) → atomic claim → in-process
  agent run → scope guard → worklog → mark completed → push.
  TOML `[autonomous_fleet]` block + boot wiring in `codebuddy-agent.ts` +
  `/fleet autonomous status|tick-now` slash sub-commands. 26 new tests
  covering all outcomes (FLEET_PAUSE, dirty repo, claim_lost,
  out_of_scope rollback, timeout, priority threshold).

- **Phase (d).19 — `peer.chat-stream` V1.1**. Wire-level: new
  `peer:chunk` frame + `emitChunk` in `PeerMethodContext`. Server-side
  `peer.chat-stream` method calls `client.chatStream()` and pushes
  deltas via `ctx.emitChunk` while still returning the aggregated text
  in the final `peer:response`. Client-side
  `FleetListener.requestStream(method, params, onChunk, options)`
  routes per-request `peer:chunk` frames to the callback. Falls back
  to local aggregation when transport doesn't support streaming.
  9 new tests.

- **Phase (d).20 — Autonomous v0.2: Ollama spokes**.
  `resolveProviderFromEnv()` public helper on
  `peer-chat-client-factory.ts` returns `{ provider, apiKey, baseUrl,
  model, isLocal }` for non-`peer.chat` consumers (e.g.
  `CodeBuddyAgent`). New `FleetTask.preferLocal` hint +
  `WorklogFileEntry.{provider, model}` for cost audit. New
  `[autonomous_fleet].llm_provider` TOML field
  (`'cloud'` default V0.1 / `'auto'` / explicit provider id) +
  `resolveTickProvider()` priority cascade
  (`preferLocal` → `llm_provider` → GROK fallback). `/fleet autonomous status`
  shows resolved provider preview. 12 new routing tests.

### Added — Wake dormant code (Phase (d).21, three ships)

- **NotificationManager wake** (Tier D-1).
  `src/agent/proactive/notification-default-sink.ts` exposes
  `notify()` / `notifyQuick()` helpers that apply `shouldSend()` gates
  (channel allowlist, quiet hours, rate limit) and log via
  `logger.info`/`warn`. `wireDefaultNotificationSink()` boot-time
  registration. `agent-executor` fires a notification after every tool
  completion (low priority on success, high on failure). 8 new tests.

- **progress-tracker wake** (Tier D-2).
  `src/agent/planner/progress-default-sink.ts` exposes a process-level
  singleton + log-based default sink that emits at 25/50/75/100
  thresholds (avoids per-tool log spam).
  `agent-executor.runTurnLoop()` calls `progress.start(maxToolRounds)`
  at loop entry and `progress.update()` per tool completion. 8 new
  tests.

- **V0.5 metrics TTL enforcement** (Tier C-3). Replaces the warn-only
  branch in `enhanced-coordination.ts:enablePersistence()` with
  `await clearMetrics()` + `initializeMetrics()` reset when
  `ageDays > metricsTtlDays`. Stale metrics no longer bias allocation
  across process restarts. 5 new tests; existing
  `persistence-integration.test.ts` updated to assert the new
  enforcement behaviour.

### Tests

- 75+ new tests across the three branches; full session test count
  growth is 27,366 / 27,366 + audit follow-ups in V1.0.0 final.
- TypeScript clean (root + cowork); existing fleet/agent regression
  suites (43 + 44 + 18 + …) all green.

---

## [1.0.0-rc.5] — 2026-05-04

**Fifth release candidate** — convergence Manus AI. Two ships post-rc.4
that complete the persistence trilogy (auto-memory + lessons + writing
discipline) and adopt Manus AI's structured prompt blocks pattern. Both
ships followed the now-established "wake dormant code via system
directive + RAG always-include" recipe — 7th and 8th iterations of the
session pattern.

The session as a whole: 4 release candidates (rc.2 = 6 ships, rc.3 = 3
ships, rc.4 = 4 ships, rc.5 = 2 ships) = 15 functional commits + 4
release commits + 2 audit docs. The releases pattern is now an operating
rhythm: ship narrow → bump version → repeat.

### Added
- **`<writing_rules>` system prompt directive** — proactive output
  discipline inspired by Manus AI's structured prompt blocks pattern
  (gist `renschni/4fbc70b...`, May 2026 reverse-engineering of Manus AI).
  Complements `output-sanitizer.ts` (post-hoc strip) by instructing
  the LLM BEFORE generation: never emit control tokens (`<|im_start|>`,
  `<think>`, GLM-5 brackets, etc.), no zero-width chars, markdown
  structure (code fences with language hint, file:line references for
  navigability), no meta-commentary ("As an AI..."), no gratuitous
  emoji, prefer "I don't know" over fabrication. Always-on (no
  memoryEnabled gate — output discipline is universal). 4 new tests in
  `tests/services/prompt-builder.test.ts`. The 7th iteration of the
  "system directive narrow ship" pattern this session — closes the
  Manus AI structured-blocks gap (Option B; Option A = full refactor
  with `<browser_rules>`/`<shell_rules>`/`<system_capability>` blocks
  remains deferred V1.x as it requires extensive validation).

- **Lessons feature activation (Manus AI-inspired)** — system-prompt
  `<lessons_directive>` + RAG always-include for `lessons_add` /
  `lessons_search` + removal of the complexity gate that dropped lessons
  context on trivial multi-round queries. Mirror of the `a2a4f72`
  auto-memory activation pattern. The Manus AI-inspired feature
  (`src/agent/lessons-tracker.ts`, 405 lines) was complete but dormant —
  the LLM never proactively called the tools because no system directive
  told it WHEN. This ship surfaces the 4 categories
  (RULE / PATTERN / CONTEXT / INSIGHT) with explicit triggers ("after
  user correction", "before similar tasks search lessons first"), and
  differentiates `lessons_add` from `remember` (lessons = actionable
  patterns + rules; remember = facts + preferences). 4 new tests in
  `tests/services/prompt-builder.test.ts`. The 6th iteration of the
  "wake dormant code" pattern this session — completes the persistence
  trilogy: auto-memory (facts) + lessons (patterns) + ICM (cross-session
  episodic, managed elsewhere).

---

## [1.0.0-rc.4] — 2026-05-04

**Fourth release candidate**. Four ships post-rc.3 focused on the
**conversational subagent surface**: a fresh audit of Claude Code's
source (now available locally), Phase A+C implementation closing the
audit, two new user-facing slashes (`/subagent` for discovery,
`/swarm` for one-command team-lead spawning inspired by Korben's
article on Claude Code's hidden Swarms mode).

The releases pattern of the session continues: rc.2 (6 ships), rc.3
(3 ships), rc.4 (4 ships). All narrow, all tested, all building on
existing infrastructure rather than inventing new modules.

### Added
- **`/swarm <task>` slash command** — UX wrapper around the existing
  `MultiAgentSystem` (V0.4) that exposes the team-lead pattern in one
  memorable command. Forces strategy=parallel for the run, delegates
  to `/agents run`, restores the user's previous strategy in a finally
  block. Inspired by Korben's article on Claude Code's hidden Swarms
  mode (`tengu_brass_pebble` flag + `claude-sneakpeek` patch) — Code
  Buddy ships the infrastructure built-in (`WorkflowOrchestrator` +
  `ParallelSubagentRunner`, max 10 workers), so no patching needed.
  Sub-actions: `/swarm <task>` (dispatch), `/swarm stop`, `/swarm status`,
  `/swarm help`. Two new internal helpers exported from agents-handler:
  `_peekActiveStrategy` / `_setActiveStrategy` (underscore-prefixed,
  not for user-facing slash). 11 new tests (mocking handleAgents +
  strategy state). Documentation added to `getting-started.md` under
  "Local swarm (no peers needed)" — pointers from Fleet section so
  users discover both options together.

- **`/subagent` slash command + `code-reviewer` hardening** — surfaces
  the `PREDEFINED_SUBAGENTS` registry to users. `/subagent list` shows
  the 7 predefined subagents (Explore, code-reviewer, debugger, etc.)
  with their tools whitelist + disallowedTools blacklist; `/subagent
  info <name>` shows full details including system prompt preview.
  Read-only handler (no spawn — main agent handles spawning via tool).
  Closes the UX gap that left the `Explore` subagent shipped in `4ae5a07`
  invisible to users (`/agent` is for custom agents, `/agents` for
  MultiAgentSystem; `/subagent` is the new third surface for the
  conversational subagents). Bonus: `code-reviewer` now has the same
  `disallowedTools` blacklist treatment as Explore (defense-in-depth
  against custom configs that might extend the whitelist), plus a
  short READ-ONLY MODE statement at the top of its system prompt.
  11 new handler tests + 1 new code-reviewer test.

- **`Explore` subagent (read-only-strict) + `disallowedTools` field on
  `SubagentConfig`** — implements **Phase A + Phase C** of the Claude Code
  subagent audit (`AUDIT-CLAUDE-CODE-SUBAGENT-2026-05-04.md`). Reuses the
  existing `src/agent/subagents.ts` infrastructure (already had
  `SubagentManager`, `ParallelSubagentRunner`, whitelist filtering — turns
  out Code Buddy's subagent infra was more mature than I'd realized).
  Three reinforcements:
  1. New `disallowedTools?: string[]` field on `SubagentConfig` —
     defense-in-depth blacklist applied AFTER the whitelist filter in
     `Subagent.run()`. Pattern from Claude Code's
     `BuiltInAgentDefinition.disallowedTools` (exploreAgent.ts:67-73).
  2. New `"Explore"` (capital-E) entry in `PREDEFINED_SUBAGENTS` with
     a strict READ-ONLY MODE system prompt (adapted from Claude Code's
     `exploreAgent.ts:13-57`), `tools: ["view_file", "search"]` whitelist,
     and `disallowedTools: ["bash", "str_replace_editor", "create_file",
     "apply_patch", "delete_file"]` blacklist.
  3. Legacy `"explorer"` lowercase alias kept for backward compat AND
     gets the same hardening (was a silent loophole pre-rc.4: bash was
     in the whitelist so `mkdir`/`rm` worked on a "read-only" agent).
  10 new tests (`tests/agent/subagents-explore-readonly.test.ts`).
  60/60 existing subagent tests still pass. Phase B (architectural
  enforcement layer) deferred — the whitelist+blacklist combo covers
  enforcement needs for V1.

### Audit shipped
- **Claude Code subagent + plan mode audit**
  (audit sous-agents du 2026-05-04, dépôt privé de passation,
  268 lines) — 3rd iteration of the audit-doc pattern, this time with
  direct access to the Claude Code source (`D:\ExampleProjects\claude-code-source-code-main`).
  Audited 4 zones: plan mode workflow phasé (⚠️ partial), structured user
  questions (✅ complete parity), subagent specialization (⚠️ partial — the
  central gap), background scheduling (⚠️ partial). Identifies 3-phase
  adaptation roadmap; **Phase A + Phase C shipped in this release** via
  the Explore subagent + disallowedTools field above. Pattern produced
  5 ships across the 3 audits done this session.

### Notes for V1 final (1.0.0)
Same items as rc.3, narrowed by what shipped here:
- Live smoke test of `peer.chat` with ≥2 providers on ≥2 hosts still
  pending (operator validation, hub-pull blocker on the Linux host)
- `withStreamRetry` activation by default deferred until ≥1 week of
  opt-in observation without regressions
- Migration of `agent-executor.ts:636` and `:844` to `getCuratedHistory()`
  deferred (would close the latent compression-without-repair gap)
- Phase B of the subagent audit (architectural enforcement layer)
  deferred — the whitelist+blacklist combo covers V1 needs
- Vue agrégée des 7 sources mémoire deferred
- Mode `buddy init --update` deferred
- `/swarm` shared task board between subagents deferred (TodoWrite is
  main-agent only)

---

## [1.0.0-rc.3] — 2026-05-04

**Third release candidate**. Three follow-up ships after rc.2 closing the
final Gemini CLI audit recommendation, surfacing the auto-memory feature
in `/status`, and turning `getting-started.md` into an actionable
playbook so new users (and other Claudes discovering the project) can
be productive in 5 minutes.

### Added
- **`MessageHistoryManager.getComprehensiveHistory()` /
  `getCuratedHistory()`** (`d7472e1`) — explicit raw-vs-curated
  distinction at the facade layer (`src/agent/facades/message-history-manager.ts`).
  Closes the **third and final** Gemini CLI audit recommendation
  (`AUDIT-GEMINI-CLI-AGENTIC-LOOP-2026-05-04.md` reco #3) — all 3 of 3
  recommendations now shipped (recos #1 + #2 closed in rc.2 via
  `cd653ab`/`2a06864`/`7ec4bc0`). Comprehensive returns raw stored
  history (debug, audit). Curated applies `repairToolCallPairs()` from
  `src/context/transcript-repair.ts` — orphan tool_results removed,
  lost tool_calls get synthetic `[result lost during compaction]` stubs.
  Compression is intentionally NOT applied (model-specific, lives in
  `ContextManagerV2`). Internal state never mutated. **Additive only**:
  no existing callers migrated (deferred V1.0.0 final to limit blast
  radius). Posed the foundation for the T6 test backlog: 9 new tests in
  `tests/agent/facades/message-history-manager.test.ts` — first
  dedicated test file for this facade.
- **`/status` Memory section** (`0afc199`) — extended the existing
  `handleStatus` (`src/commands/handlers/missing-handlers.ts:837`)
  with a one-line Memory dashboard cell showing `N project • N user •
  last update: …`. Surfaces the auto-memory writeback (rc.2 `a2a4f72`)
  without typing `/memory recent`. Silent skip on missing data
  (memory section is best-effort, never blocks the rest of the
  dashboard from rendering). 4 new tests covering empty state,
  populated state with relative time, error fallback, and footer hint.
- **`docs/getting-started.md` extensions** (`dc1f7eb`) — entry doc
  extended from 122 → 244 lines. Three new sections close the
  "Code Buddy utilisable + les Claudes peuvent l'utiliser pour
  dialoguer" gap reported during testing:
  - **Auto-memory** — explains the proactive `remember` writeback
    with concrete examples and inspection commands. Mirrors the
    Claude Code MEMORY.md UX pattern.
  - **Talking to other Claudes (Fleet)** — 30-second quickstart
    (`buddy server` listener side, `/fleet listen ws://...` peer side).
    Calls out the two stated objectives (real-time inter-AI
    collaboration + pilot local LLMs from any peer over Tailscale).
    Points to `fleet-guide.md` for depth.
  - **Troubleshooting** — 9 issues with diagnosis + fix (401, ESM,
    slow startup, stale lock files, permission prompts, memory not
    persisting, fleet AUTH_FAILED, fleet drops, ripgrep, mid-stream
    errors). Plus pointers to `buddy doctor`, `fleet-guide.md`,
    CHANGELOG, GitHub Issues.

### Notes for V1 final (1.0.0)
Same items as rc.2, narrowed by what shipped here:
- Live smoke test of `peer.chat` with ≥2 providers on ≥2 hosts still
  pending (operator validation, hub-pull blocker on the Linux host)
- `withStreamRetry` activation by default deferred until ≥1 week of
  opt-in observation without regressions
- Migration of `agent-executor.ts:636` and `:844` to `getCuratedHistory()`
  deferred (would close the latent compression-without-repair gap but
  touches the agentic loop core)
- Vue agrégée des 7 sources mémoire deferred
- Mode `buddy init --update` deferred
- `/memory recent` color polish deferred (small follow-up)

---

## [1.0.0-rc.2] — 2026-05-04

**Second release candidate**. Six narrow ships during a single session
focused on three areas identified in review: agentic loop hardening, memory
management ("très important"), and cross-CLI fleet alignment.

### Added
- **Auto-memory writeback** (`a2a4f72`) — system-prompt directive teaches
  the LLM when to call the `remember` tool; RAG selector force-includes
  it in the always-available list. The LLM now proactively persists user
  preferences, architectural decisions, and non-obvious gotchas to
  `.codebuddy/CODEBUDDY_MEMORY.md` (project) or `~/.codebuddy/memory.md`
  (user) without explicit user intervention. Same UX pattern as Claude
  Code's auto-managed `MEMORY.md`. Gated on `memoryEnabled +
  persistentMemory` being wired (no-op when the markdown backend is
  absent).
- **`/memory recent [N] [scope?]`** (`b2424cc`) — recency view on the
  persistent memory store. Shows the last N entries (default 10, max 50)
  sorted by `updatedAt` desc, with relative timestamps ("2 minutes ago")
  and category. Scope filter (`project` | `user`) optional. UX surface
  for the auto-memory feature: operators can see in one command what the
  LLM just persisted and `/memory forget` what is noise.
- **`AGENTS.md` cross-CLI scaffold** (`841bd0b`) — `buddy --init` now
  generates `AGENTS.md` at the project root. This is the emergent
  cross-CLI convention file read by Claude Code, Gemini CLI 0.20+,
  Cursor, Codex, and Code Buddy itself (already wired in
  `jit-context.ts` and `bootstrap-loader.ts`). Minimal "30-second
  first-glance" guide with build/test/lint commands, conventions,
  architecture, and pointers to `.codebuddy/CONTEXT.md` /
  `.codebuddy/CODEBUDDY.md` for detail. Idempotent (skip on re-run,
  `--force` overwrites). Lives at root so it is committed alongside
  the codebase, not gitignored under `.codebuddy/`.
- **`withStreamRetry` helper** (`cd653ab`) — pure async-generator wrapper
  with exponential backoff retry on retryable network errors
  (ECONNRESET, ETIMEDOUT, "socket hang up", undici stream terminated).
  Default predicate covers Node network codes + undici / fetch error
  names; non-retryable errors (auth, validation, 4xx semantic) propagate
  immediately. AbortSignal-aware. Standalone module
  (`src/codebuddy/stream-retry.ts`), 26 tests covering happy path,
  retry-then-succeed, exhaustion, custom predicate, exponential backoff
  timing (with fake timers), abort during retry wait. Derived from the
  comparative audit Gemini CLI vs Code Buddy
  (`AUDIT-GEMINI-CLI-AGENTIC-LOOP-2026-05-04.md`, recommendation #1).
- **`processUserMessageWithStreamingEvents`** (`7ec4bc0`) — new
  collector method on `agent-executor.ts` that returns
  `{ entries, streamingEvents }`, allowing sequential callers to access
  streaming-only events (`ask_user`, `tool_stream`, `token_count`,
  `reasoning`, `steer`) that the existing `processUserMessage` silently
  drops. Backward compat: existing method unchanged. Closes Gemini CLI
  audit recommendation #2.

### Changed
- **`CodeBuddyClient.chatStream`** (`2a06864`) — wraps the dispatch
  (Gemini-native or OpenAI-compat strategy) in a generator factory and
  applies `withStreamRetry` when opt-in is active. Opt-in resolution
  order: per-call `ChatOptions.streamRetry` (boolean or
  `{ maxAttempts, initialDelayMs, maxDelayMs }`) wins when explicitly
  set (including `false`), else env var `CODEBUDDY_STREAM_RETRY=1`,
  else no retry. Default off — full backward compat. Trade-off
  documented: a retried stream restarts from the beginning, so callers
  see duplicated chunks across the retry boundary (matches Gemini CLI
  behavior; true delta-resume requires LLM-level support not available
  today). 6 wirage tests on top of the 26 helper tests.
- **`ChatOptions`** — new optional `streamRetry?: boolean | {…}` field
  documenting the per-call opt-in path and the env var fallback.

### Fixed
- **`alwaysInclude` propagation in tool selector** — `getRelevantTools`
  in `src/codebuddy/tools.ts` accepted the option but silently dropped
  it before reaching `selectRelevantTools` (the convenience function in
  `src/tools/tool-selector.ts:778` only forwarded `maxTools`). Strategy
  callers like `tool-selection-strategy.ts` thought their `alwaysInclude`
  list was honored — silently was not. Fixed by extending the
  `selectRelevantTools` signature with `alwaysInclude?: string[]` and
  propagating through `getRelevantTools`. Latent bug, surfaced while
  shipping auto-memory (`remember` had to be force-included for RAG to
  always show it).

### Audit follow-ups closed
Post-Gemini-CLI-source audit
(audit boucle agentique du 2026-05-04, dépôt privé de passation) :
- Reco #1 (mid-stream retry exponential backoff) — helper `cd653ab` +
  wirage `2a06864`
- Reco #2 (streaming events visibility in sequential mode) — `7ec4bc0`
- Reco #3 (history curation explicit `getComprehensiveHistory` vs
  `getCuratedHistory`) — deferred V1.x

### Notes for V1 final (1.0.0)
- Live smoke test of `peer.chat` with ≥2 providers on ≥2 hosts still
  pending (operator validation, hub-pull blocker on the Linux host)
- `withStreamRetry` activation by default deferred until ≥1 week of
  opt-in observation without regressions
- Vue agrégée des 7 sources mémoire deferred (Persistent + Enhanced +
  Lessons + Decision + KG + ICM + Auto-capture)
- Mode `buddy init --update` (preserve user edits via marker comments)
  deferred — needs structural markers in generated files
- Smoke test E2E auto-memory deferred (full agent boot too costly)

---

## [1.0.0-rc.1] — 2026-05-04

**Release candidate**. Signal that Code Buddy is approaching its first
stable major release. The core feature set is now complete:
- Multi-provider AI agent (15 providers via OpenAI-compat routing,
  plus native Gemini, plus Ollama/local)
- Multi-agent orchestration (V0.4.1 with conflict auto-resolve,
  adaptive allocation, WorkflowOrchestrator)
- **Multi-AI fleet hub** (Phases (d).1 → (d).16a) — peers can
  `/fleet listen` to each other's events and `/fleet send peer.chat`
  to invoke each other's LLMs over WebSocket
- Comprehensive test plan T1-T5 closed (CRITIQUE-priority modules
  at ≥93% coverage)
- Two source-comparative audits (OpenClaw v2026.3.x → v5.2 + Claude
  Code source compaction) feeding actionable improvements
- 27 500+ tests passing across the repo

### Added in 1.0.0-rc.1 (V1-readiness phases)
- **V1.1** (`50dd511`): Initial CHANGELOG.md (Keep-a-Changelog format)
  covering 0.4.x → 0.5.0 → 0.5.0-fleet-infrastructure → 0.5.1-fleet
- **V1.2** (`a968695`): `docs/fleet-guide.md` — comprehensive guide for
  the multi-AI hub: 2 stated objectives (real-time inter-AI collaboration
  - pilot local LLMs), all slash commands, all peer-rpc methods, env
  config, lab examples, smoke test recipe, security model, V1.x roadmap
- **V1.3** (`b3fc4e8`): Wire adaptive auto-compact helper as opt-in
  config flag `useAdaptiveBuffer`. Default false (backward compat).
  Closes the loop on audit fix #1.
- **V1.4** (`a74bbb1`): Underscore-prefix 8 pre-existing unused-var
  lint warnings (server/index.ts catch params + smart-compaction.ts
  unused fn args). Mechanical fix, 0 behavior change.
- **V1.5** (this commit): Version bump 0.5.0 → 1.0.0-rc.1.
  README.md mentions the fleet hub in the lead paragraph.
  CLAUDE.md header notes the V1 RC status. CHANGELOG.md adds this
  entry.

### Notes for V1 final (1.0.0)
Going from rc.1 to 1.0.0 requires:
- Live smoke test of `peer.chat` with at least 2 different providers
  on at least 2 different hosts (operator validation)
- Optional: rate cap (d).16b if burn-rate problems are observed live
- Optional: audit Gemini CLI source / Codex source for one more round
  of comparative improvements
- Operator decision on the cut date

The rc.1 ship is intentional: signal the V1 intent without
pre-committing to "stable" before live multi-host validation.

---

### Backlog (not yet shipped)

- **Streaming `peer.chat-stream`** (V1.1) — current `peer.chat` is one-shot
  request/response. Streaming will let consumers see tokens as they arrive.
- **Multi-tour `peer.chat-session`** (V1.2) — `start` / `continue` / `end`
  for stateful conversations between peers.
- **Rate cap `peer.chat`** ((d).16b) — deferred until burn-rate problems
  observed live; the Gemini Ultra quota (~50M tokens/month) is generous
  enough to test without one for now.
- **Audit Gemini CLI source / Codex source** — applies the same
  comparative-audit pattern (used for Claude Code source) to other
  open-sourced agent runtimes.
- **Live smoke tests** for `peer.chat` with real provider keys (manual
  validation by the operator after each release).

---

## [0.5.1-fleet] — 2026-05-04

The fleet inter-Claude shipped its first **business method**: peers
can now ask each other's LLM a one-shot question via
`/fleet send <peer> peer.chat`. Plus two follow-up fixes derived from
a comparative audit against Claude Code source code (publicly released
~one month ago, ~50,000 GitHub forks).

### Added

- **Peer RPC routing — Phase (d).15** (`4876142`):
  - `peer:request` / `peer:response` WS frames with id-correlation map
  - Built-in methods registered at boot: `peer.describe`, `peer.ping`,
    `peer.echo`
  - `FleetListener.request(method, params, options?)` API with
    REQUEST_TIMEOUT (default 30s), AUTH_FAILED, NOT_OPEN, DISCONNECTED
    error codes
  - New `peer:invoke` ApiScope (paired with the existing `fleet:listen`)
- **Env-driven multi-provider peer.chat client wiring — Phase (d).16a**
  (`568ceda`):
  - `createPeerChatClientFromEnv()` factory auto-detects which provider
    keys are present at server boot, in priority order:
    `CODEBUDDY_PEER_PROVIDER` override → `OLLAMA_HOST` → `GROK_API_KEY`
    → `ANTHROPIC_API_KEY` → `GOOGLE_API_KEY`/`GEMINI_API_KEY` →
    `OPENAI_API_KEY`. Local first to spare cloud quotas.
  - `wirePeerChatBridge()` now accepts a `providerInfo` second arg,
    surfaced via `peer.describe.peerChatProvider` so remote Claudes can
    discover which LLM lives behind a given peer.
  - `apiVersion` bumped from `d.15` to `d.16` in `peer.describe`.
- **Adaptive auto-compact threshold helper** (post-audit fix #1,
  `09d47d7`):
  - New `src/context/auto-compact-threshold.ts`. Pure module exposing
    `computeAutoCompactThreshold(maxContextTokens, model?, options?)`
    and `pickBufferTokens(model, options?)`.
  - Per-model buffer table (Claude Opus 16K, Sonnet 13K, Haiku 8K,
    Gemini Pro 13K, Flash 10K, Grok-3 12K, Grok-4 14K, etc.) with
    case-insensitive substring matching.
  - Resolution priority: explicit `bufferTokens` > per-call
    `bufferTokensByModel` > env `CODEBUDDY_AUTOCOMPACT_BUFFER_TOKENS`
    > default table > fallback.
  - Helper not yet wired into `ContextManagerV2.shouldAutoCompact`
    (deferred to V1.3 to stay narrow).

### Fixed

- **Tool pair preservation in truncation** (post-audit fix #3,
  `c05b5ea`): when `SmartCompactionEngine.truncateMessages` cuts the
  conversation between an assistant `tool_use` and its matching
  `tool_result`, downstream `validateToolCallOrder()` would silently
  strip the orphan. New pure helper `preserveToolPairs(kept, original)`
  re-injects the missing parent in original-order position. Pair
  integrity > strict budget compliance.

### Changed

- `peer.describe` payload now includes `peerChatProvider`
  (`{ provider, model, isLocal } | null`) so consumers can probe which
  LLM/model a peer will use before sending `peer.chat`.

### Tests

- 11 new tests for `peer-chat-bridge` ((d).15)
- 18 new tests for `peer-chat-client-factory` ((d).16a)
- 12 new tests for `tool-pair-preserver` (audit fix #3)
- 33 new tests for `auto-compact-threshold` (audit fix #1)

Total **874+ tests across `tests/server/` + `tests/gateway/` +
`tests/fleet/` + `tests/context/`**. Typecheck clean. Lint clean on
all touched files.

### Source audit

The comparative audit Claude Code source vs Code Buddy
SmartCompactionEngine is archived in
le dépôt privé de passation (audit compaction du 2026-05-04).
3 actionable improvements identified — #3 and #1 shipped, #2 (preview
mode before apply, M scope) deferred to `1.0.0` final.

---

## [0.5.0-fleet-infrastructure] — 2026-05-03

The day the inter-Claude fleet became real. 16 narrow phases shipped
in a single working day, plus 5 critical-priority test files. The
hardware setup (GPU_NODE PC 3090, HUB G7 PT, Linux hub Ryzen
AI 9 HX 470) and Tailscale mesh (`100.x.x.x` private network) became
the first operational multi-AI hub on the lab.

### Added — Fleet inter-Claude (Phases (d).1 → (d).14)

- **Phase (d).1** (`d108d9b`): Server-side `fleet:*` event broadcast
  surface gated on the new `fleet:listen` ApiScope. WS plumbing only.
- **Phase (d).2** (`1fa6798`): `agent-executor` broadcasts tool exec
  events (`tool_started`, `tool_completed`, `tool_error`) to the fleet.
- **Phase (d).3** (`8632314`): `MultiAgentSystem` broadcasts workflow
  lifecycle events (`start`, `event`, `complete`).
- **Phase (d).4** (`1ff86f7`): Subagent session events (`spawn`,
  `message`) added to the fleet bus.
- **Phase (d).5** (`fa7432c`): Receiver side. `FleetListener` client +
  `/fleet listen` slash command.
- **Phase (d).6** (`98664d8`): `FleetListener` auto-reconnect with
  exponential backoff via the shared `ReconnectionManager`.
- **Phase (d).7** (`783157f`): Server-side broadcast backpressure with
  drop-on-overflow. Per-client `bufferedAmount` ceiling.
- **Phase (d).8** (`263dcf1`): Mirror of (d).7 for the Gateway WS
  surface (`src/gateway/ws-transport.ts`).
- **Phase (d).9** (`24f3031`): Peer presence beacon — periodic
  `fleet:peer:heartbeat` + `lastSeen` tracker + `⚠ stale` flag in
  `/fleet status`.
- **Phase (d).10** (`9b623b1`): Compaction lifecycle notices —
  `fleet:peer:compacting:start` / `:complete` bridged from
  `SmartCompactionEngine` events.
- **Phase (d).11** (`acc918a`): In-memory event history ring +
  `/fleet history [N] [--peer <name>]` slash.
- **Phase (d).12** (`f2a7a5a`): Multi-peer fan-in. `/fleet listen` can
  now hold N concurrent peers via a `Map<peerId, ActiveListener>`.
  Replaces the V0.4.1 single-peer singleton. New `--name <id>` arg.
- **Phase (d).13** (`6ede944`): Peer RPC routing. `/fleet send <peer>
  <method>` for active request/response between peers (mirror of
  OpenClaw's `node.invoke`, audited 2026-05-04).
- **Phase (d).14** (`9ca5b7e`): Role taxonomy + spawn depth cap +
  trace propagation. `CODEBUDDY_PEER_ROLE=main|orchestrator|leaf`,
  `CODEBUDDY_PEER_MAX_DEPTH` (default 3), `traceId` propagation
  end-to-end. Closes recursive-spawn risk.

### Added — Test plan T1-T5 (CRITIQUE coverage)

Audit-driven test plan, 5 zones identified as critical-without-coverage:

- **T1 — `permission-modes.ts`** (`9e9cd8f`): 38 tests, **100%
  coverage** all axes (statements / branches / funcs / lines).
- **T2 — `agent-context-facade.ts`** (`f9daa2b`, re-cadré ex-T3): 27
  tests, 100% lines, 91% branches. Lazy-init contract validated.
- **T3 — `model-routing-facade.ts`** (`88e4ea0`): 39 tests, 100% all
  axes. resolveModelForIntent priority cascade fully exercised.
- **T4 — `prompt-builder.ts`** (`a80d0ef`): 22 tests, 93% lines.
  Truncation budget guard validated incl. 32K hard cap edge.
- **T5 — `infrastructure-facade.ts`** (`3f4a224`): 17 tests, 96% lines.
  initializeMCP fire-and-forget paths covered.

Note on T2 re-cadrage: the original test plan T2 was `write-policy.ts`,
but it was already at 100% coverage with 19 existing tests (audit false
negative). Promoted T3 to T2 and shifted the rest.

### Source audits (2026-05-03)

Two comparative audits informed the design choices:

- **OpenClaw `v2026.3.14` → `v2026.5.2`** (general-purpose agent,
  ~25k tokens): identified 3 alignement bricks for inter-AI harmony —
  presence beacon (mirrored in (d).9), compaction notices (mirrored
  in (d).10), role taxonomy (mirrored in (d).14).
- **OpenClaw `node.*` RPC pattern** (Explore agent, ~15k tokens):
  request/response correlation map, `node.invoke` envelope, capabilities
  discovery — all mirrored in (d).13.

---

## [0.5.0] — 2026-04-27 to 2026-05-02

Multi-agent V0.3 → V0.4.1 phases + A2A protocol POC + Ollama spoke
infrastructure. Set the stage for the fleet inter-Claude work that
followed.

### Added — Multi-agent V0.3 → V0.4.1

- **Phase H+I+J+K (V0.3)**: Sessions wake-up, ConfirmationService gates,
  per-task checkpoint resume, persistent workflow state.
- **Phase L (V0.4)** (`647ba58`): Cost tracking + budget cap with
  graceful workflow interrupt.
- **Phase M (V0.4.1)** (`9ae6a65`): Conflict auto-resolve, narrow
  scope (`prefer-reviewer` / `code_overlap`), losing tasks blocked.
- **Phase N (V0.4.1)** (`62c31ef`): Adaptive allocation cross-session
  persistence (`~/.codebuddy/agents/metrics.json` schema v0.4).
- **Phase O (V0.4.1)** (`3bfe829`): `WorkflowOrchestrator` for
  concurrent + queued workflows.

### Added — A2A protocol POC (Niveau 1 → 3)

- POC Niveau 1: Spoke registration via `POST /api/a2a/agents/register`
  - heartbeat. Hub at the always-on Linux host `203.0.113.10:3000`.
- POC Niveau 2 (`6bf7349`): Cross-host task router forwarding to remote
  spokes via HTTP.
- POC Niveau 3 (`677a146`): Skill-based routing dispatch on
  `/tasks/send`. Smart skill selection (`074fd3d`).

### Added — Ollama spoke infrastructure

- `world-model/scripts/ollama_a2a_spoke.py` (Python wrapper, ~150 LOC):
  transforms a local Ollama instance into an A2A-compliant spoke that
  registers with the hub and answers task forwards.
- Defensive fixes: cross-platform hostname, `--name`/`--url` overrides,
  nested A2A text payload extraction.

### Added — OpenClaw alignment audit (waves 1-4)

7 phases per wave, each ~3-5 commits, importing the most relevant
patterns from OpenClaw `v2026.3.x` releases — context engine pluggable,
ACPX sessions, browser batch + profiles, Slack Block Kit, Gateway TLS
skip, backup CLI, Docker timezone, env blocklist, transcript repair,
cron session binding, gateway health monitor, plugin describeMessageTool,
Feishu cards + reasoning, output sanitizer, gateway WS origin
hardening (GHSA-5wcw-8jjv-m286), image content pruning, provider
plugin onboarding, `config set` command, per-agent params,
`doctor --fix`, `CODEBUDDY_CLI` env, `update --tag`, `/btw` slash,
`sessions_yield`, Firecrawl, pluggable sandbox backends, extension
relay removal, provider-bundled plugins, `imageGenerationModel`
config, `/plugin` singular, multiple security fixes.

---

## [0.4.x] — 2026-mars

Pre-fleet era. ~1,300 commits worth of refactor work, Cowork desktop
GUI integration, RTK Windows fix, ICM bridge wiring, security audits
(2026-03-07, 2026-03-10, 2026-03-11), 60+ test files fixed. Audit
OpenClaw initial waves identified the path that led to 0.5.0.

Highlights:

- Code Buddy V4 status (V4.1 + V4.3 + V4.4 livrées, V4.2/V4.5+ déférés)
- Heartbeat tick (`tools/heartbeat_tick.py`) for autonomous fleet
- DailyReset reactivation
- 8 built-in agents: PDF, Excel, DataAnalysis, SQL, Archive,
  CodeGuardian, SecurityReview, SWE
- Multi-agent system foundations

The full pre-0.5 history is preserved in git log; this CHANGELOG
starts the structured record at 0.5.0.

---

## Notes for fleet Claudes

When pulling this branch on GPU_NODE / HUB / the Linux hub:

1. `git pull --rebase` to get the latest fleet phases + post-audit fixes
2. Restart your `codebuddy-a2a.service` (or equivalent) to pick up
   the new server-side handlers (peer-rpc, peer-chat-bridge,
   compaction-bridge, heartbeat-broadcaster)
3. Check the new env vars in `docs/fleet-guide.md` (if you want to
   activate `peer.chat` as a real LLM endpoint, set
   `GOOGLE_API_KEY` / `GROK_API_KEY` / `ANTHROPIC_API_KEY` /
   `OPENAI_API_KEY` or `OLLAMA_HOST`)
4. Smoke test cross-host: from one peer,
   `/fleet listen ws://<other-host>:3000/ws --auto-reconnect --api-key $K`
   then `/fleet send (default) peer.describe` should return the other
   peer's hostname + provider info.

Fleet is the major V1-defining feature. All other infrastructure is
mature and stable.

<!-- Historique des formulations conservées lors de la réunion -->
  Validation de prise en main intégrale à l'aveugle par agy sur machine vierge (`~/DEV/cb-install-test-2026-09-05/`, HOME isolé, profil sans clé API, sans secret ni compte ChatGPT, `f845aa5f6`). Clonage depuis GitHub (`codex/audit-systeme-nerveux-2026-09-01`), `npm install` (1 846 paquets installés, 0 erreur native avec better-sqlite3, sharp et ripgrep), `npm run build` en 37,5 s (compilation TypeScript sans erreur, 8 compétences bundlées, manifeste généré). Exécution sans blocage de `--help`, `--version` (affichant `2.0.0`), `doctor` (code 1 signalant l'absence de modèle sélectionné sans crash ni trace), `whoami`, `sensory status [--json]`, `rules templates`, `improve status`, et `buddy server --port 3457` avec arrêt propre SIGTERM en 11 ms. Alignement documentaire dans `docs/getting-started.md` (remplacement de « 1.0 release-candidate » par « 2.0 ») et neutralisation du prénom de l'auteur dans le rapport (`2ebd40660`).
