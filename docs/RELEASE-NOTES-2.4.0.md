## Code Buddy 2.4.0

Cette version rassemble les changements depuis la version npm 2.2.0, y compris le travail des candidats 2.3.0 et 2.4.0-rc.1.

### Avant la mise à jour

- Node.js 22.23.4 au minimum.
- Les hooks, serveurs MCP et autres configurations actives d’un projet nécessitent un dépôt approuvé avec `buddy trust`.
- `buddy server` et `buddy daemon` écoutent en boucle locale par défaut. Configurer l’authentification avant tout accès distant.
- Cowork s’installe depuis les sources ou une AppImage. Le paquet npm fournit le CLI.

### Nouveautés

- Fournisseur `claude-cli`, reprise de session via `/resume`, diagnostic avec `buddy doctor` et entretien guidé avec `buddy grill`.
- Navigation Cowork en cinq sections, historique des versions et annulation par session.
- Édition plus sûre des blocs ambigus, contrôles des fichiers d’identifiants suivis et réglages d’API éphémères par défaut.

Le détail et les limites figurent dans le [journal des versions](https://github.com/phuetz/code-buddy/blob/v2.4.0/CHANGELOG.md).
