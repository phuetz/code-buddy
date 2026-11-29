---
paths:
  - "src/**"
  - "cowork/**"
  - "tests/**"
  - "buddy-vision/**"
---

# Architecture à préserver

Déplacé depuis `CLAUDE.md` le 29/11/2026. Claude Code charge ce fichier seul dès qu’il travaille sur un fichier de `src/`, `cowork/`, `tests/` ou `buddy-vision/`. Contenu inchangé, liens ajustés au nouveau dossier.

- Commencer tout changement spécifique à un modèle dans `src/config/model-tools.ts`. Les motifs portent d’abord sur le nom complet, puis sur la famille sans préfixe ni étiquette de routage. La découverte locale peut abaisser un plafond déclaré. Un catalogue hébergé peut remplacer une estimation de famille. `CODEBUDDY_MAX_CONTEXT` prime. `ContextManagerV2` et le vrai constructeur de prompt (`src/services/prompt-builder.ts`) utilisent ces capacités. Le budget usuel du prompt est la moitié de la fenêtre après réserve de sortie, plafonnée à 32 000 jetons. [Résolution et surcharges](../../docs/agents-reference.md#configuration-des-modèles)
- Modifier le tour commun dans `runTurnLoop` et ses collaborateurs sous `src/agent/execution/`. Conserver les injections conditionnelles des leçons et des tâches dans les deux modes. Le collecteur séquentiel transforme `ask_user` en texte assistant. Préserver la réparation des paires appel/résultat (`src/context/transcript-repair.ts`) lors de la préparation et de la compaction. Conserver les résultats en vol. Assainir les sorties dans l’exécuteur et le processeur de messages avec `src/utils/output-sanitizer.ts`.
- Le moteur de contexte d’un plugin passe par `registerContextEngine()`. Réserver `ownsCompaction` aux plugins de confiance, puis leur laisser la compaction. La sélection RAG des outils et son cache par tour dépendent aussi des métadonnées utilisées par `tool_search`. [Boucle, contexte et édition](../../docs/agents-reference.md#boucle-et-contexte)
- Respecter les priorités croissantes du pipeline de `CodeBuddyAgent` ([les douze priorités](../../docs/agents-reference.md#boucle-et-contexte)). Réinitialiser les compteurs par tâche avec `resetForNewTask()`. `AutoObservationMiddleware` se branche dans `enableAutoObservation()`.
- Garder le garde de boucles par tâche, y compris en YOLO. Tenir compte du résultat dans la détection de stagnation et exempter les outils `repeatSafe`. Garder la décision de confirmation dans `ConfirmationService`. Préserver les refus de politique avant toute autorisation de session.
- Pour ajouter un outil, fournir le schéma de fonction et l’adaptateur de registre correspondant, renvoyer un `ToolResult`, renseigner mots-clés et priorité dans `src/tools/metadata.ts`. Garder ce catalogue importable depuis le navigateur Cowork. Mettre les effets et avertissements dans `src/tools/tool-effect.ts`.
- Pour `peer.tool.invoke` et `.stream`, respecter dans l’ordre la liste `CODEBUDDY_PEER_TOOL_ALLOWLIST` (défaut `view_file,list_directory,search`), le marquage de lecture seule `fleetSafe: true`, les scopes du pair, puis le confinement du chemin réel à `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT`. Sans racine, refuser avec `PEER_WORKSPACE_NOT_CONFIGURED`. Appliquer ensuite `PolicyEngine` et transmettre tout `needs_approval` à `ConfirmationService`. Refuser faute de confirmation. Conserver les limites profondeur/rôle et la confidentialité de `peer.chat-session.list` (métadonnées seules). [Flotte](../../docs/fleet-guide.md)
- L’auto-amélioration ne modifie jamais `src/`. Conserver le bac à sable, le pare-feu et les portes empiriques, y compris pour chaque candidat et le composite. Le pont sensoriel est local et refuse un en-tête Origin (`suppress_origin=True` en Python). [Référence des sous-systèmes](../../docs/reference-sous-systemes.md)
- Dans Cowork, partager `mainWindow` par les accesseurs de `window-management.ts`. Garder le fournisseur partagé intégré, l’ordre de capture de `workflow_started` et la relance de file en microtâche sur `task_created`. Pour développer sous Linux, utiliser `npm run build:vite` dans `cowork/`. [Procédure Cowork](../../docs/agents-reference.md#cowork)
