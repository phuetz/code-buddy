# Memento — générations neuves pour les longues boucles

`buddy loop --memento` (et `/loop --memento` en session) relance périodiquement une instance
**neuve** de l'agent. Elle hérite de l'espace de travail et d'un court **carnet** écrit à la fin
de la génération précédente. But : casser la « fixation », quand un agent s'entête sur une mauvaise
piste parce que tout son contexte la justifie.

Source : Anthropic, Frontier Red Team, 12/10/2026, *AI models may be capable of self-replicating
without access to a datacenter* (harnais « Memento » : 1,5 h par génération, 6 h au total ;
Qwen3.5-9B passe de 45 % à 61-84 % de réussite sur 6 générations, sans réentraînement). Les auteurs
précisent que ce n'est pas un harnais universellement fort.

## Usage

```bash
buddy loop "Corrige le bug de facturation" --memento \
  --memento-turns 3 --memento-generations 4 --verify-cmd "npm test"
```

| Option | Défaut | Rôle |
|---|---|---|
| `--memento` | désactivé | active le mode ; sans lui, `buddy loop` est inchangé |
| `--memento-turns <n>` | 3 | tours d'une génération |
| `--memento-generations <n>` | 4 | nombre maximal de générations |
| `--memento-minutes <n>` | — | durée maximale d'une génération (vérifiée **entre** deux tours) |
| `--memento-notebook-max <n>` | 4000 | taille maximale du carnet (≥ 500) |
| `--memento-task <nom>` | objectif haché | identifiant stable, lui aussi haché ; dossier `.codebuddy/memento/tache-<empreinte>/` |

Avec `--memento`, `--max-turns` est ignoré : le budget est `générations × tours`. Le budget de coût
(`--budget`) borne l'ensemble des générations.

En session (TUI) : `/loop --memento --memento-turns 2 <objectif>`. Une seule instance d'agent
existe ; la « génération neuve » y est un **contexte neuf** (l'historique de l'agent est vidé,
l'affichage reste). Le budget de l'objectif devient `générations × tours + 1`, pour que le plafond
habituel de 20 tours ne coupe pas Memento. En session, le vérificateur ne tourne que lorsque le juge
dit « fait » : un tour sans vérification est noté `unverified` dans le carnet.
Si `/loop --memento` est le premier message, il initialise la session avant de poser l’objectif :
la sauvegarde du premier tour ne change ainsi pas la clé utilisée par le suivi, la pause et la reprise.
Une erreur d’initialisation refuse le démarrage ; les sessions existantes et le mode éphémère sont préservés.

Non pris en charge : Cowork (`/loop` n'est pas dans `COWORK_TOKEN_SURFACES`) et `buddy -p "/loop …"`
(un seul tour, aucune relance).

## Déroulement d'une génération

1. Un agent neuf est créé (`buddy loop`) ou son contexte est vidé (`/loop`).
2. Une boucle de dev ordinaire tourne, avec tout ce qui la protège : vérificateur indépendant
   (ou `--verify-cmd`), couche structurelle, verrou des tests, garde de boucle d'outils.
3. Si l'objectif n'est pas prouvé fini, le modèle sortant rédige le carnet **sans outils**, à partir
   des preuves que la boucle a vues (il ne peut donc rien modifier après la dernière vérification).
   Rubriques imposées : stratégies essayées, échecs (et pourquoi), ce qui a marché, état des tests,
   conseil pour la suite.
4. La boucle ajoute ses propres faits (verdicts par tour, fichiers touchés, dernière vérification),
   masque chaque champ complet (objectif, erreur, preuves et entrée du rédacteur compris) avec le moteur de rédaction des secrets (`getDataRedactionEngine`, celui du registre de
   preuves) **avant toute troncature**, le borne, et l'écrit dans `.codebuddy/memento/<tâche>/carnet.md` (+ copie
   `historique/generation-N.md`). Si le modèle échoue, le carnet existe quand même (faits seuls).
5. Le carnet est injecté au **premier tour** de la génération suivante, présenté comme des notes à
   vérifier, pas comme des consignes. Le juge et le vérificateur lisent toujours l'objectif seul.
6. Dans une génération Memento, le vérificateur décide seul du « done » (`verifierOwnsDone`) : la
   porte de preuve du juge, qui exige un champ `evidence`, n'est pas ajoutée, comme pour `/loop`.
   Sans `--memento`, `buddy loop` garde cette porte, exactement comme avant.

Un carnet laissé par une exécution précédente n'est jamais injecté en génération 1 : il est déplacé
dans `historique/precedent-<date>.md`.

Les nouveaux dossiers utilisent `tache-` suivi de 32 caractères hexadécimaux de SHA-256,
calculés sur l’objectif complet ou l’identifiant fourni. Aucun texte de ces entrées ne passe dans
le nom du dossier, même si le filtre ne reconnaît pas un secret. Deux entrées identiques retrouvent
le même dossier. Les anciens dossiers à nom lisible ne sont ni migrés ni effacés automatiquement ;
ils ne sont plus recherchés par ce mode. L’empreinte est un identifiant, pas un chiffrement.

Le contenu dépend des motifs du moteur de masquage existant : cela ne garantit pas la détection
d’un secret arbitraire ou déjà fragmenté dans une sortie d’outil ou de modèle. Memento évite de
fragmenter lui-même un secret avant le filtre. Les journaux ordinaires de `buddy loop`, qui affichent
l’objectif, restent hors de ce masquage ; ne pas fournir de véritable identifiant dans un objectif.

## Arrêts

- objectif prouvé fini : aucune génération de plus ;
- dernière génération atteinte : pause « memento: N génération(s) épuisée(s) ». Si la dernière
  vérification a confirmé mais que le juge n'a pas conclu, le message le dit au lieu d'annoncer
  « sans preuve » ;
- budget de coût atteint, ou test signalé incohérent avec vérification refusée (`blocked:`) : pas de
  nouvelle génération. Le second cas garde la règle de la garde anti-triche (un humain doit trancher)
  et conserve les signalements dans le résultat final.

## Fichiers

- `src/agent/dev-loop/memento.ts` — `runMementoLoop`, carnet, injection.
- `src/agent/dev-loop/dev-loop.ts` — options additives `firstTurnPreamble`, `onTurnEvidence`,
  `maxDurationMs`, `now` ; `pausedReason` dans le résultat.
- `src/goals/goal-memento.ts` — `/loop --memento` en session ; `GoalTurnOutcome.mementoReset`.
- Tests : `tests/agent/dev-loop-memento.test.ts`, `tests/goals/goal-memento.test.ts`,
  `tests/hooks/input-handler-memento.test.tsx`, `tests/commands/loop-cli-options.test.ts`.
