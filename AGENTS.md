# Instructions du dépôt

Lire [CLAUDE.md](CLAUDE.md) avant de travailler ici. Il rassemble les règles de coordination, de test, de configuration et d’architecture communes aux agents.

- Après le commit, exécuter `npm run validate` pour couvrir lint, types, check:pack, check:package, Vitest et les gardes du dépôt.
- Pour l’inventaire des outils et fournisseurs, utiliser `npx tsx scripts/generate-catalog.ts --json`. Le client inclut la stratégie de sous-processus `AgyCliProvider`.
- `buddy server` expose HTTP et le WebSocket `/ws` sur un seul port (*one port*). Une origine refusée sur le WebSocket reçoit `403 Forbidden origin`. En HTTP, le navigateur vérifie la présence d’`Access-Control-Allow-Origin`.
