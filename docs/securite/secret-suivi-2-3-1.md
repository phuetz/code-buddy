# Secret suivi par Git et exécution du shell

## Garantie

Dans un dépôt où l’index ou l’arbre de HEAD contient un nom classé par Code Buddy, BashTool refuse toute commande, y compris une commande publique. Il renvoie `TRACKED_SECRET` avant l’interprétation, la réécriture ou la diffusion du premier octet. Le refus vaut aussi pour un fichier supprimé du disque ou dont la suppression est préparée dans l’index. L’opérateur peut continuer à travailler sur les fichiers ordinaires avec les outils d’édition.

Le scénario est celui d’un agent qui choisit librement la commande et ses arguments au sein d’une session ouverte sur le dépôt. L’installation de Code Buddy, le binaire Git de l’opérateur et le système hôte sont de confiance. Le classement porte sur les noms et emplacements reconnus par `secret-files.ts`. Une valeur confidentielle enregistrée dans un fichier public, un message de commit ou une sortie déjà enregistrée échappe à ce classement.

## Décision avant exécution

Le processus parent examine le dépôt du répertoire effectif, celui du processus, celui du workspace actif et ceux des répertoires supplémentaires déclarés au sandbox. Il remonte au propriétaire de chaque répertoire, y compris depuis un sous-dossier ou un worktree lié. Git fournit les noms de l’index et les suppressions préparées relativement à HEAD. Les noms sont séparés par NUL. Le contrôle n’imprime ni contenu, ni nom de fichier, ni diagnostic non filtré de Git.

Chaque inventaire Git a une limite de 16 Mio par sortie et un délai de cinq secondes par processus. Même un dépôt sans identifiant devient indisponible aux lanceurs si ces limites sont dépassées. Les sondes utilisent un exécutable Git hors de ces dépôts, des arguments fixes, un environnement dédié et la protection des opérations Git internes. Un inventaire illisible, tronqué ou hors délai, un dépôt nu ou une entrée de sous-module entraînent `GIT_INVENTORY_UNVERIFIED`. Le parent refuse alors la commande. Un répertoire hors dépôt reste utilisable si les autres racines vérifiées le permettent. Les exceptions pour les modèles publics de fichiers d’environnement sont les noms exacts du fichier JSON livré et validé. L’option opérateur de lecture des secrets ne donne aucune autorisation au shell.

La décision précède le choix de bwrap, Landlock, Docker, du backend distant ou du lancement sur l’hôte. BashTool refait le contrôle après la phase d’approbation, avant de remettre la commande au backend ou de lancer l’exécutable local. Les sous-processus d’une commande refusée ne démarrent jamais. Une règle Git de configuration ou un montage en lecture seule ne suffiraient pas à interdire la **lecture** de toutes les représentations d’un fichier.

## Vecteurs et surfaces

Dans la colonne des alias, `shell_exec` et `terminal` utilisent BashTool. `shell_git` utilise GitTool et passe également par le contrôle. `file_read` suit le lecteur natif. La recherche `search_code` passe par le registre et y est refusée en dépôt protégé. Les colonnes pair et MCP décrivent les outils livrés par Code Buddy dans leur configuration habituelle.

| Vecteur dans le dépôt protégé | BashTool | Alias shell | Lecteurs intégrés | Pair `peer.tool.invoke` | Serveur MCP Code Buddy |
|---|---|---|---|---|---|
| Objets libres, packs, commandes Git de contenu (`show`, `cat-file`, `log -p`, `grep`, `archive`) | Refus | Refus | Pas d’interpréteur Git. Les octets d’un objet ne sont pas classés d’après son ancien nom | Aucune méthode shell par défaut. Même limite pour les octets exposés par un lecteur | Refus pour Bash. Les outils de lecture gardent leurs propres limites |
| Recherche récursive, pipe, sous-shell | Refus | Refus | Recherche filtrée par chemin | Recherche filtrée par chemin dans la racine déclarée | Refus pour Bash. La recherche dépend du lecteur MCP exposé |
| `eval`, variable ou chemin construit | Refus | Refus | Argument traité comme chemin | Argument traité comme chemin | Refus pour Bash |
| `xargs`, `find -exec` | Refus | Refus | Aucune exécution | Aucune exécution | Refus pour Bash |
| Script préparé puis lancé | Refus du lancement | Refus | Lire ou écrire un script ne l’exécute pas | Outils en lecture seule | Refus du lancement par Bash |
| Interpréteur Python ou Node | Refus | Refus | Aucune exécution | Aucune exécution | Refus pour Bash |
| Création ou lecture d’archive par une commande | Refus | Refus | Une archive déjà constituée peut contenir une copie sous un nom public | Une copie déjà constituée sort du classement par nom | Refus pour Bash. L’outil natif d’archive a sa propre politique |
| Lien symbolique vers le fichier classé | Refus | Refus | Le contrôle du chemin résolu bloque le lecteur de fichiers par défaut | La cible résolue est contrôlée dans le workspace du pair | Refus pour Bash. Règle du lecteur pour les fichiers |
| Lien dur sous un nom ordinaire | Refus, même si la commande utilise l’autre nom | Refus | Lecture sous le nom ordinaire non garantie | Même limite | Refus pour Bash. Même limite pour le lecteur |

### Outils du modèle et scripts projet

La boucle de l’agent et le registre consultent l’admission du workspace avant de confier une action à son outil. Dans un dépôt protégé ou dont l’inventaire est incertain, seules les opérations natives nommées dans `src/config/data/secret-file-policy.json` peuvent passer par ce registre. La liste comprend la consultation de fichier, le listing, la création, le remplacement et le patch, ainsi que leurs alias. Leurs contrôles de chemins continuent de s’appliquer. Un nouveau lanceur ou une extension ne reçoit aucune permission implicite. Le serveur MCP Code Buddy reprend cette décision pour les appels qu’il délègue à l’agent. Le pont du pair conserve ses propres lecteurs et son propre périmètre.

| Lanceur | Contrôle |
|---|---|
| `app_server` | Le démarrage vérifie le répertoire du serveur, puis le vérifie de nouveau après l’approbation éventuelle. Le lancement du tunnel vérifie le projet du serveur. Une commande refusée ne produit aucun journal enfant. |
| `build_project`, `test_runner`, `lint_project`, `format_project`, `task_verify` | L’outil vérifie la racine effective avant d’exécuter un script npm, un binaire local, un plugin de formatage ou un contrôle de projet. |
| `deploy` | Le registre refuse l’outil dans le dépôt protégé. L’API de déploiement contrôle aussi toute action qui lance un client externe. La génération de texte seule ne lance aucun client. |
| `docker`, `kubernetes`, `shell_docker`, `shell_k8s` | Refus à l’admission de l’outil dans le workspace protégé. Un second contrôle précède le processus Docker ou kubectl, y compris le port-forward. Aucun montage ni manifeste n’est remis au moteur par un appel refusé. |
| Autres outils via le registre, dont `shell_process` | Refus par défaut, y compris pour un outil ajouté après cette version. Les cinq opérations de fichiers restent soumises à leurs politiques natives. |

Les commandes des hooks de cycle de vie et des hooks utilisateur asynchrones sont contrôlées avant lancement. Les intégrations activées par l’opérateur hors de ces appels, notamment le hook synchrone de compaction, les plugins installés et les services déjà lancés, disposent des droits de leur propre processus.

Le lancement d’un PTY intégré, le passage de main au terminal Ink et le runner `execute_code` passent également par le contrôle. Les conteneurs, les services d’un cluster et les processus préexistants gardent leurs propres accès. Les serveurs MCP tiers, leurs ressources et les outils d’extensions exécutent leur propre code avec les droits de leur processus.

## Plateformes et limites

| Plateforme | Comportement prévu | Limite |
|---|---|---|
| Linux avec bwrap utilisable | Refus dans le parent avant bwrap. Une sonde exécutée dans un espace de noms réseau privé a lancé le build du dépôt propre et refusé celui du dépôt classé | Le contrôle ne masque pas les inodes ou les objets Git à l’échelle de l’hôte |
| Linux sans bwrap utilisable, y compris Landlock et Docker | Même refus, y compris avant une escalade | Aucun confinement supplémentaire promis pour une commande admise |
| Windows | Même contrôle Node et Git pour Windows, avant le shell ou PowerShell | Sonde native sur Windows avec Node 24.14 et Git 2.54 : build public exécuté, puis `TRACKED_SECRET` pour le build et l’admission de `app_server`. Suite et CLI complètes non éprouvées |
| macOS | Même contrôle avant le shell ou Seatbelt | Exécution native et particularités du volume à vérifier |

L’inventaire porte sur l’index et HEAD des racines examinées au moment du contrôle. **Les secrets uniquement historiques** (autre branche, ancien commit, stash, reflog, objet orphelin), les magasins alternatifs, les copies et les dépôts voisins ou imbriqués hors de cet inventaire ne bénéficient pas d’une garantie de confidentialité. Une référence présente uniquement sur une autre branche est hors inventaire, même dans le même dépôt. Une commande lancée dans un autre projet et capable d’accéder au dépôt par les droits de l’hôte sort du périmètre. Il en va de même d’un processus déjà démarré et d’une modification concurrente de l’état Git après le contrôle. Cette décision dans le parent ne révoque aucun descripteur ouvert et ne constitue pas une politique d’accès du noyau.

## Vérification reproductible

`npm test -- tests/security/tracked-secret-shell.test.ts` crée ses dépôts dans `_qa/`, y prépare un identifiant explicitement factice et les retire après essai. Les 18 commandes témoins manipulent des données publiques. Les assertions demandent le refus propre au dépôt, l’absence de sortie et, en streaming, une fin immédiate. Le même binaire de contrôle doit fonctionner dans le dépôt propre. Le rouge mesure l’absence de cette décision sur la base. Il ne compte pas des divulgations.

`npm test -- tests/security/tracked-secret-admission.test.ts` vérifie en complément les états de l’index, les noms liés, le refus d’un Git illisible, les autres lanceurs et le passage par un client MCP avec transport en mémoire.

`npm test -- tests/security/tracked-secret-launchers.test.ts` vérifie le refus des lanceurs intégrés, des alias de conteneur et d’un outil nouvellement enregistré. Un build sur le projet propre et un listing natif sur le projet protégé servent de témoins positifs.

Sous Unix, trois exécutables factices consignent également les consultations d’images Docker, du contexte kubectl et du statut Fly. Chacun est lancé une fois sur le projet propre. Le même appel sur le projet classé renvoie le refus avant d’atteindre l’exécutable.
