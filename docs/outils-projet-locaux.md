# Outils de projet locaux

## Racine de travail et graphe

En session ou avec `buddy mcp serve`, les chemins de `json_query`, `csv_preview`, `git_summary`, `project_map`, `dep_inspect`, `code_stats`, `todo_scan`, `env_doctor` et `sbom_generate` sont relatifs au répertoire de travail de l’appel. `root: "."` désigne ce répertoire. Un chemin absolu est accepté s’il reste dans cette racine, avant et après résolution des liens. Les classes de ces outils appelées directement hors du registre gardent leurs paramètres absolus. Les outils de scripts de projet `build_project`, `lint_project`, `format_project` et `test_runner` attendent une racine absolue.

`code_graph` ouvre à la première requête le graphe `.codebuddy/code-graph.json` du projet actif. Les opérations `graph_*` de `codebase_map` utilisent la même lecture et acceptent une racine explicite dans l’espace de travail. La sortie indique le fichier et la date de construction lorsqu’un graphe persistant est disponible.

`archive` résout ses chemins relatifs depuis le répertoire où Code Buddy est lancé. Il crée le parent de la destination si nécessaire, après contrôle de la destination. ZIP utilise le support intégré. Les formats TAR requièrent un exécutable `tar` qui prend en charge la compression choisie. Les règles d’accès s’appliquent aux chemins et aux liens résolus.

## Lancement des scripts du projet

`lint_project` et `format_project` lancent le paquet `eslint` ou `prettier` installé dans le projet ou à la racine de son dépôt Git. Un paquet, ou un dossier `node_modules` entier, lié hors du dépôt est refusé. `test_runner` et `build_project` lancent `npm run test` et `npm run build` avec un `npm` extérieur au projet. Ces quatre outils n’utilisent pas de shell pour démarrer le programme et lui donnent l’environnement filtré, sans clés ni jetons, sans `GIT_*` ni `NPM_CONFIG_*`. Le script de `package.json` reste du code du projet : il peut lancer ce qu’il veut.

## Mentions `@git`

`@git log`, `@git diff` et `@git blame <fichier>` acceptent une liste d’options d’affichage et de choix des commits, des révisions, puis des chemins du projet. Sans `--`, le premier mot qui est un fichier existant ou contient un joker commence les chemins. Pour un fichier supprimé, écrire `@git log -- ancien.ts`. Pour une branche qui a le nom d’un dossier, écrire `@git log docs --`. La syntaxe de chemin propre à Git, comme `:(top)` ou `:/`, est refusée.

## Dépendances locales

- `sbom_generate` inventorie les manifestes installés dans `node_modules`. Si le dossier manque, restaurer les dépendances du projet avec son gestionnaire de paquets puis relancer.
- `markdown_convert` utilise `markitdown` dans le `PATH` ou le binaire indiqué par `CODEBUDDY_MARKITDOWN_BIN`. L’environnement Python de ce binaire doit contenir le paquet `markitdown` et les extensions nécessaires au format à convertir.
- `object_detect` utilise l’interpréteur Python indiqué par `python_path` ou `CODEBUDDY_YOLO_PYTHON`, puis ses valeurs de repli. Le paquet `ultralytics` doit être installé dans cet interpréteur. Son absence et celle de l’interpréteur donnent deux erreurs distinctes.

Ces outils signalent les prérequis manquants sans installer de paquets.

## Diagnostic LSP

`buddy lsp status` vérifie la présence des commandes. `buddy lsp diagnostics fichier.ts` et `lsp_diagnostics` démarrent le serveur et attendent une publication. Le client attend jusqu’à 30 secondes après l’ouverture du document et laisse une seconde entre la dernière publication et l’affichage quand les diagnostics arrivent en plusieurs lots. Une publication vide et une absence de publication donnent des résultats distincts.

Sous Node 24, la fixture TypeScript a livré des erreurs de type et de nom inconnu avec `typescript-language-server` 4.4.0 et `typescript` 5.9.3. Le couple `typescript-language-server` 6.1.0 et `typescript` 7.0.2 a échoué dès `initialize` avec `Could not find a valid TypeScript installation`. Le paquet TypeScript 7 mesuré ne contient pas le `tsserver` JavaScript attendu par ce serveur. Pour ce serveur LSP, fournir une installation qui expose un `tsserver` compatible. La compilation de Code Buddy utilise son propre TypeScript.
