# Fusion de la chasse aux bugs — 9 novembre 2026

La fusion locale est commise et structurellement fusionnable. La validation globale reste partielle : restrictions de sockets/IPC et de capture de sous-processus, plus une garde de modèles déjà rouge sur la cible. Aucun code de production n’a été retouché manuellement.

## Têtes et périmètre

- Branche du lot : `sol/cb-chasse-bugs-conflit-cible-9nov-2026-11-09`.
- Cible vérifiée avant fusion : `32f0086534f563d39cbc3e54b81951894961cd10`.
- Chasse vérifiée avant fusion : `ec325db33d28d81cb7495798304398ae9bb2edc6`.
- Commit de fusion : `2d2dc99fb7b037b973d4b24cae70ea776cfc9a89`. Parents : `5bb83ecdfa0ca8035a0069b862f5684887e27358` (réservation depuis la cible) et `ec325db33d28d81cb7495798304398ae9bb2edc6`.
- Ce commit documentaire complète le compte rendu ; le SHA complet de remise et la validation exécutée après ce commit sont consignés dans `<PARTAGE_DU_LOT>/auteur/RAPPORT.md`.
- Rapport initial créé avant inspection ; HOME isolé `<QA_ARTIFACTS>/home`. Aucun stash, reset, rebase, nouveau clone/worktree, push, PR, tag ou déplacement de la cible/source.

## Conflit et résolution

Commande exécutée : `git merge --no-ff refs/heads/astra/20261109-cb-chasse-bugs-patchs-9nov-2026-11-09`.

Conflit unique dans `docs/FABLE5-CODEX-COORDINATION.md`, au sommet du tableau : la réservation du lot et la ligne premier client Linux d’un côté, les deux lignes de la chasse de l’autre. Les quatre lignes ont été conservées. `src/index.ts` a été fusionné automatiquement.

Comparaison des multiplicités de toutes les lignes non vides : cible 1070 lignes, chasse 1071, parent réservé 1071, résultat 1073 ; zéro ligne perdue, zéro doublon ajouté. Les répétitions historiques préexistantes sont conservées. Preuve : `preuves/coordination-union.json`. La ligne de réservation de ce lot est ensuite mise à jour pour la passation ; aucune ligne des parents n’est modifiée.

Relecture de `src/index.ts` : premier import `./security/operator-env-capture.js`, ligne 3 ; 34 imports statiques, zéro déclaration identique ni liaison importée en double ; 19 signatures de commande, zéro doublon. Les deux imports des modules `fs` et `path` ont des liaisons différentes et existaient déjà. Comparé à la chasse, seuls l’import et l’appel de `formatChatOnlyHeadlessWarning` du premier client Linux s’ajoutent. `src/commands/login-prerequisites.ts:13` contient toujours `buddy onboard`, avec `buddy doctor --fix` ligne 14 ; fichier identique octet pour octet à `a46ebf8f792abb2607620cae7c639bd50b154ee2`.

`git diff --cached --check` avait signalé un espace final hérité dans `tests/_chasse-9nov/agent-racine--skill-prompt-perime.test.ts:372` ; la source relue n’a pas été retouchée.

## Preuve réelle

Les sorties intégrales et les commandes exactes sont archivées dans `preuves/*.raw.log` et `preuves/*.result.json`, hors code livré. Les chiffres ci-dessous proviennent des originaux capturés, sans reconstruction d’une vue réduite.

| Commande | Résultat vu |
|---|---|
| `npm run typecheck` | 0 ; trois projets ; 17,326 s |
| `npm run lint` | 0 ; 0 erreur, 2644 avertissements ; 187,566 s |
| `npm run build` | 0 ; dist compilé ; 8,349 s |
| `npm test -- --configLoader native <114 chemins>` | Avant build : 101 fichiers verts, 11 rouges, 2 ignorés ; 336 assertions vertes, 8 rouges, 37 ignorées, 1 erreur ; code 1 |
| `npm test -- --configLoader native tests/security/audit-2026-10-21/n01-env-bypass-cli.test.ts tests/wizard/non-interactive-setup-loop.test.ts` | Après build, sur la fusion : 2 fichiers, 8 assertions vertes, aucune ignorée ; code 0 ; 49,096 s |
| `node dist/index.js --help` | 0 ; aide réelle produite |
| `node dist/index.js login` sans terminal | 1 attendu ; affiche bien `buddy onboard` et `buddy doctor --fix`, sans démarrer OAuth |
| `node dist/index.js login --no-browser` | 1 attendu ; redirige vers `buddy onboard` |
| `node dist/index.js --model qwen3.5:4b -p /help --output-format text` | 0 ; aide slash réelle et journal `status: completed` ; aucun tour LLM |
| `git merge-tree --write-tree refs/heads/feat/index-vectoriel-rust-2026-09-21 HEAD` sur la fusion | 0 ; arbre `f693bf92860bd781fa09b2b7daa7aa64fafbc910` |

Sélection : 112 fichiers encore présents touchés par la chasse, plus le test de `a46ebf8f79` et l’audit n01 ; `tests/unit/sql-agent-portable.test.ts`, supprimé par la chasse, est exclu puisqu’absent. Liste exacte : `preuves/tests-final-paths.json`. Le build est nécessaire pour que les cinq cas de n01 ne soient pas ignorés.

### Validation post-fusion

Commande : `npm run validate -- --configLoader native <les 114 chemins de preuves/tests-final-paths.json>`, après le commit de fusion. Code 1, 250,431 s. Le harnais exécute toutes les étapes malgré les erreurs.

- Lint : 0 erreur, 2644 avertissements ; typecheck : trois projets verts.
- Tests : 102 fichiers verts, 11 rouges, 1 ignoré ; 341 assertions vertes, 8 rouges, 32 ignorées ; une exception non gérée `listen EPERM`. Les refus de bind touchent les bancs HTTP/WS et leurs hooks ; les délais ne constituent pas une preuve de défaut du correctif. Une sonde indépendante de `net.Server.listen(0, '127.0.0.1')` rend également `EPERM` (`preuves/loopback-probe.json`).
- `check:pack` : cache Vite inaccessible à travers le lien global node_modules (`EROFS`). Montage corrigé ensuite : dépendances partagées en lecture seule, cache `.vite-temp` dans le lot.
- `check:package` : sous-processus `npm pack` sans tableau JSON capturé. L’appel direct `npm pack --dry-run --json --ignore-scripts` réussit (0), 6602 entrées ; ce résultat ne valide pas la garde.
- `check:secrets` : trois scans sans fuite.
- `check:personal-data` : chemin privé puis libellés d’hôtes du rapport neutralisés dans les commits documentaires ; aucune exception ni protection désactivée.
- `check:no-hardcoded-models` : l’exécutable tsx échoue sur son socket IPC (`EPERM`). Appel direct `node --import tsx scripts/check-no-hardcoded-models.ts` : échec réel 512/511 ; `onboarding.ts` compte 16/15. Fichier, garde et baseline identiques à la cible, témoin dans `preuves/models-target-witness.json` ; ce défaut hérité n’est pas corrigé dans cette mission de fusion.

La passe sur la tête documentaire exacte est conservée dans le rapport de partage ; aucune étape en échec ci-dessus n’est annoncée verte par anticipation.

### Voies distantes et propreté

`voie_distante.py` a été essayé sur `<CIBLE_WINDOWS>`, puis `secondaire`. Dans les deux cas : `mode: local`, `raison: cible indisponible en moins de 5 s`, code local 1. Windows : aucune exécution, aucun code Windows ni SHA d’archive à citer (aucun transfert). Premier repli local avant liaison des dépendances : module TypeScript7 absent, puis corrigé par réutilisation des dépendances de la chasse. Journaux : `preuves/voie-initiale/resultat.json` et `preuves/voie-secondaire/resultat.json`.

Aucune copie de sources créée pour la QA. Aucun serveur démarré avec succès, aucun modèle chargé, aucun processus manuel laissé en fond. Les dépendances liées n’ont pas été modifiées. FICHE-CLONE tenue à jour hors Git ; compilation non ajoutée aux commits.

## Ce que je ne peux pas savoir

La suite serveur positive sous un hôte autorisant les sockets n’a pas pu être exécutée ici. Windows, macOS, fournisseurs distants et interface Electron non testés dans ce lot. Les succès de la relecture source ne sont pas revendiqués comme rejoués dans cet environnement.

## À porter dans la méthode

Méthode harnais, avant relecture du pilote : compiler dist avant l’audit n01 ; sans build ses cinq cas sont ignorés. La garde documentaire lit HEAD : précontrôler le texte avec detect puis rejouer après commit. Pour l’économie, relire le filtre LM : l’enveloppe Python de capture a été classée générique, sans réduction utile.

## Mesure des outils

Point de mesure avant la dernière passe ; le rapport de partage fournit les compteurs de clôture. JSON intégral : `preuves/lm-resizer-stats-avant-cloture.json`.

```json
{
  "commands": 14,
  "original_bytes": 1605115,
  "compressed_bytes": 1605189,
  "bytes_saved": 0,
  "original_tokens": 432966,
  "compressed_tokens": 432990,
  "tokens_saved": -24
}
```

Aucune information utile cachée par LM Resizer ; aucun identifiant tee émis. Les originaux indépendants sont conservés. Limite mesurée : `bytes_saved` est saturé à 0 malgré une expansion de quelques octets par les en-têtes d’échec. Reproduction : `HOME=<QA_ARTIFACTS>/home lm-resizer stats --json` ; comparer `original_bytes - compressed_bytes` à `bytes_saved`.

Code Explorer : 4 requêtes (`processPromptHeadless` deux fois, `canAttemptInteractiveLogin`, `runOnboarding`), 0 ouverture de fichier évitée avec certitude ; 1 analyse (8452 fichiers, 256,38 s), 3 status. Première requête trop précoce : `No graph snapshot found` pendant la construction. Une réponse incomplète : `processPromptHeadless` annoncé ligne 1194 au lieu de 1211 après fusion. Limite de fraîcheur observée avant le commit de fusion : `code-explorer status` disait up-to-date malgré les changements non commis analysés pendant la fusion ; vérifier les positions par `rg -n '^async function processPromptHeadless' src/index.ts`. Aucun autre résultat faux rencontré.

## Verdict

PARTIEL

Fusion locale terminée, cible et chasse préservées ; validation officielle non verte dans cet environnement et garde des modèles déjà rouge sur la cible. Relecture indépendante et rejeu des gardes restent nécessaires avant intégration par le pilote.
