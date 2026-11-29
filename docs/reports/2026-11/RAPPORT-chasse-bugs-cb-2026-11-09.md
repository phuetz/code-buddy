# Chasse aux bugs de Code Buddy — 9 novembre 2026

Demande du pilote (9/11, 3 h 07) : « Cherche tous les bug de code buddy et corrige ».

- Agent : Claude Opus 5.5 (pilote) et sous-agents Claude ; relecture finale par une autre famille.
- Branche : `opus/cb-chasse-bugs-9nov-2026-11-09`, départ `952d8dae5a` (tête de `feat/index-vectoriel-rust-2026-09-21`).
- Worktree : `cb-chasse-bugs-9nov-2026-11-09` (sur le disque de travail, hors disque système) (worktree du lot `20261108-win-cb-suite-integration-8nov`, déjà fusionné, réutilisé et renommé : plafond de 15 worktrees atteint).
- Règles : cause prouvée avant correction, test rouge puis vert, un commit par défaut, `git add` nommé, aucune publication, aucune fusion.

## Méthode
1. Signaux objectifs sur la tête de départ : `typecheck`, `lint`, suite Vitest complète (tests rouges = candidats).
2. Lecture par sous-système (agent, outils, fournisseurs, contexte, sécurité, serveur, commandes, configuration…), chaque défaut supposé reproduit par un test avant d'être retenu.
3. Correction séquentielle des défauts confirmés, test rouge sur l'ancien code puis vert.
4. Rejeu des suites touchées, typecheck et lint sur la tête finale.

## Journal
- 03 h 10 : rapport et réservation créés avant toute inspection.
- 03 h 14 : `npm run typecheck` sur `3a688d93c4` : 2 erreurs TS2307 (`@phuetz/companion-core` introuvable). Cause : environnement, le paquet d'espace de travail `packages/companion-core` n'avait pas son `dist/` dans ce worktree réutilisé. Après `npm run build --workspace packages/companion-core` : **0 erreur**, code 0.
- 03 h 15 : `npm run lint` : **0 erreur**, 2 640 avertissements (code 0). Les avertissements ne sont pas traités comme des bugs.
- 03 h 15 : suite Vitest complète lancée (12 forks), et 21 lecteurs par sous-système (flux de travail `wf_17427cea-eeb`), chacun suivi d'un contre-relecteur par défaut qui doit le réfuter ou l'établir par un test rouge sous `tests/_chasse-9nov/`. La suite a démarré **avant** la construction de `companion-core` : ses échecs liés à ce paquet seront rejoués avant tout verdict.

- 03 h 19 : suite complète terminée (3 min 50) : **34 tests rouges** (comptés par test, pas par message) dans **16 fichiers** sur 2 876, 46 095 verts, 39 sautés. Rejoués après `companion-core` : les mêmes 34, aucun ne venait de ce paquet.
- 03 h 24 : le garde `donnees-personnelles` signalait aussi **ce rapport** (chemin absolu du worktree, ligne 7) : erreur du pilote, corrigée (nom du worktree seul). Les trois autres fichiers signalés existaient déjà à `952d8dae5a`.
- 03 h 30 : `npm run build` (code 0), puis rejeu : 3 fichiers passent (`design-system-packaging`, `mcp-add-json-cli-exit`, `fleet-supervisor` : ils exigent `dist/`, cause environnement). `check-npm-package` passe de 1 à 3 rouges avec `dist/` présent. Restent **33 rouges dans 13 fichiers**, triés un par un (flux `wf_9594fee1-b34`).

## Verdict
EN COURS
