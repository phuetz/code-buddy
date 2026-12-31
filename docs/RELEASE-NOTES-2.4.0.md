## Code Buddy 2.4.0

Cette version rassemble les changements depuis la version npm 2.2.0, y compris le travail des candidats 2.3.0 et 2.4.0-rc.1.

### Avant la mise à jour

- Node.js 22.23.4 au minimum.
- Les hooks, serveurs MCP et autres configurations actives d’un projet nécessitent un dépôt approuvé avec `buddy trust`.
- `buddy server` et `buddy daemon` écoutent en boucle locale par défaut. Configurer l’authentification avant tout accès distant.
- Cowork s’installe depuis les sources ou une AppImage. Le paquet npm fournit le CLI.
- **Hooks** : une commande de hook qui contient `${file}`, `{file}`, `{files}`, `{command}` ou `{{file}}` est refusée. Lire la valeur dans un script, par `HOOK_INPUT`. Sous Windows, `%` et `!` sont refusés aussi. Les hooks intégrés `lint-on-edit`, `format-on-edit` et `test-on-edit` ne passent plus par un shell ni par npm.
- **Reprises de `buddy autonomous-code`** : ajouter `--apply-edits` pour appliquer des modifications, ou `--run-verification` pour lancer les seuls contrôles.
- **Clés et adresses** : une clé n’est envoyée qu’à l’adresse pour laquelle elle a été résolue. Pour un proxy distant, donner `--api-key` ou la variable du fournisseur. `--api-key` et `--base-url` ne sont enregistrés qu’avec `--save-settings`.
- **Fichier d’identifiants suivi par Git** : le shell, Git et les lanceurs de build et de test se ferment dans ce dépôt.
- **Outils du projet** : ils ne reçoivent plus les variables `GIT_*` et `NPM_CONFIG_*` du terminal. Placer ces réglages dans `.npmrc` ou dans la configuration de Git.
- **Dépendances à installer à part** : `@browserbasehq/stagehand` pour l’opérateur de navigateur, `pptxgenjs` pour l’export PowerPoint, `node-llama-cpp` pour les modèles GGUF locaux.
- **Groupes Telegram, Discord et Slack** : seul un expéditeur appairé ou présent dans `allowedUsers` atteint l’agent.
- **Tâches planifiées** : arrêter les anciens démons avant la mise à jour.
- **Profil `CODEBUDDY_HOME`** : relancer `buddy login chatgpt` dans ce profil.

Les autres changements de compatibilité figurent dans le [journal des versions](https://github.com/phuetz/code-buddy/blob/v2.4.0/CHANGELOG.md).

### Nouveautés

- Fournisseur `claude-cli`, reprise de session via `/resume`, diagnostic avec `/doctor` et entretien guidé avec `buddy grill`.
- Navigation Cowork en cinq sections, historique des versions et annulation par session.
- Édition plus sûre des blocs ambigus, contrôles des fichiers d’identifiants suivis et réglages d’API éphémères par défaut.

Le détail et les limites figurent dans le [journal des versions](https://github.com/phuetz/code-buddy/blob/v2.4.0/CHANGELOG.md).
