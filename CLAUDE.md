# Travailler sur Code Buddy

## Coordination

- Garder le journal de coordination hors de l’arbre public. Le propriétaire du dépôt fait les publications (tag, release, npm, envoi distant).
- Faire `git add` fichier par fichier, jamais `git add -A` ni `git commit -a`.
- Aucun secret en clair dans les fichiers suivis. Utiliser une variable d’environnement ou SecretRef. Les lecteurs intégrés filtrent les fichiers d’identifiants classés. Depuis 2.3.1, un nom classé dans l’index ou HEAD (ou un inventaire illisible) ferme les lanceurs du modèle dans les racines contrôlées ; les autres branches, l’historique seul, les copies et les processus déjà lancés restent hors garantie ([modèle de menace](docs/securite/secret-suivi-2-3-1.md)).
- Isoler le HOME des tests sous `_qa/<mission>/home` (ignoré par Git).
- Garder ce guide court. Déplacer les inventaires et l’historique dans la documentation. Lire le [guide de démarrage](docs/getting-started.md), le [guide de la flotte](docs/fleet-guide.md) et le [journal des versions](CHANGELOG.md).

## Construire et tester

```sh
npm install
npm run dev                  # Bun
npm run dev:node             # tsx, notamment si Bun pose problème sous Windows
npm run build                # compilation TypeScript vers dist/
npm run typecheck
npm run lint
npm run validate             # lint, typecheck, check:pack, check:package, Vitest, secrets, données personnelles, modèles en dur
npm test                     # suite Vitest
npm test -- tests/path/to/file.test.ts
npm run format               # écriture Prettier, format:check pour la vérification
npm run check:circular       # dépendances circulaires (madge)
npm run build:gui            # build de cowork/
npm run dev:gui              # Vite et Electron
```

Privilégier un filtre de chemin pour les tests de développement. Ajouter les nouveaux tests dans `tests/`. Pour exécuter toute la suite, inclure aussi les tests historiques `src/**/*.test.ts`. Relancer `npm run validate` **après le commit** pour contrôler l’archive HEAD livrée. Sous Linux x64, le contrôle des secrets inspecte aussi l’index et l’arbre de travail. Prévoir Git, Python 3 avec Pillow, ffprobe, Tesseract (eng+fra) et gitleaks 8.30.1 (binaire épinglé amorcé sous Linux x64, requis dans le PATH ailleurs).

Pour un changement utilisateur CLI, flotte ou auto-amélioration, lancer l’application avec un profil temporaire. Capturer les entrées, sorties et résultats des outils, analyser l’échec et ajouter la régression ciblée. `scripts/verify-cli-live.py` capture Ink/ANSI avec un modèle réel sous Linux/macOS. Garder les traces avant/après sans secrets dans `<QA_ARTIFACTS>` (`Z:\qa-artifacts` sous Windows). Un code de sortie nul, un avis de la flotte ou une proposition d’appel ne prouvent pas le résultat. Identifier les plateformes et le réseau réellement exercés.

## Testing Gotchas

- Lire les [pièges des tests](docs/testing-gotchas.md) avant d’écrire, de corriger ou de relire un test, et avant toute délégation au Verifier (chemins, HOME, confiance des fixtures, Windows, BashTool, Commander, Verifier).
- Garder `tests/setup/home-isolation.ts` en premier dans `setupFiles`. Appeler `trustProjectFixtures()` au sommet d’un test de chargeur de projet. Garder la capture opérateur (`src/security/operator-env-capture.ts`) comme premier import des points d’entrée qui chargent l’environnement, impérativement avant tout chargement de `.env`. Faire suivre chaque nouveau `dotenv.config()` de `restoreOperatorOnlyEnv()`.

## Architecture à préserver

- Garder le chargement paresseux des services lourds de l’agent et les imports différés des commandes CLI. Profiler avec `PERF_TIMING=true`. Reproduire l’inventaire par `npx tsx scripts/generate-catalog.ts --json` (filtrer `entries` par `family`). Le client utilise notamment `AgyCliProvider` pour Antigravity. [Points d’entrée et fournisseurs](docs/agents-reference.md#agent-et-fournisseurs)
- Avant de modifier `src/`, `cowork/`, `tests/` ou `buddy-vision/`, lire les [règles d’architecture](.claude/rules/architecture.md) : `model-tools.ts`, `runTurnLoop`, pipeline des middlewares, gardes et confirmations, outils, `peer.tool.invoke`, auto-amélioration, Cowork. Claude Code les charge seul pour ces chemins. Les outils de Code Buddy (`buddy import`, ressource MCP des instructions) ne suivent pas ce renvoi.
- `buddy server` partage un seul port (*one port*, 3000 par défaut) entre HTTP et `/ws`. Une origine refusée reçoit `403 Forbidden origin` sur le WebSocket. HTTP omet `Access-Control-Allow-Origin`. Protéger l’accès par le réseau et le JWT. Pour émettre un jeton, utiliser `buddy token`. [Serveur et appareils](docs/agents-reference.md#serveur-et-appareils)

## Conventions et références

- Aucune configuration en dur. Utiliser les données validées de `src/config/data/*.json` et prévoir la surcharge utilisateur appropriée. Garder une nouvelle fonction optionnelle derrière une variable `CODEBUDDY_*`, avec comportement identique octet pour octet lorsqu’elle est absente. [Variables et valeurs par défaut](docs/environment-variables.md)
- Utiliser `src/utils/atomic-write.ts` pour les états JSON/Markdown. En lecture vide ou tronquée, prendre la valeur de repli et avertir une fois. Conserver `O_APPEND` pour les journaux JSONL. Utiliser le `logger` en production, les tests espionnent notamment `logger.warn`.
- TypeScript strict, éviter `any`. `noUncheckedIndexedAccess` est actif. `exactOptionalPropertyTypes` reste désactivé. ESLint contrôle les variables et paramètres inutilisés. Utiliser deux espaces, des apostrophes et des points-virgules. Fichiers kebab-case et composants React PascalCase.
- En ESM, utiliser `import.meta.url` avec `fileURLToPath` pour retrouver le répertoire du module. Les imports relatifs de sources TypeScript portent l’extension `.js`. Réserver l’introduction d’alias de chemins à une migration d’ensemble. Suivre Conventional Commits.
- Pour les modes, commandes CLI et slash, consulter `buddy --help-all`, `/tools` et le [répertoire des commandes](docs/agents-reference.md#commandes-et-modes). Pour la mémoire, les workflows, le film, Code Explorer et les innovations optionnelles, voir les [guides par sous-système](docs/agents-reference.md#guides-par-sous-système).
