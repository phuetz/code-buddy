# Transformer une idée en plan avec grill

`grill` mène un entretien en français (par défaut) ou en anglais. Chaque ronde présente toute la frontière : les décisions dont les prérequis sont résolus. Les questions ont des identifiants stables (Q1, Q2…), une recommandation que « oui » accepte, et peuvent débloquer des branches ultérieures. Les faits du projet sont cherchés par les outils de lecture du moteur.

```bash
buddy grill "Une liste de tâches locale"
buddy grill "A local task list" --lang en
```

Répondre `oui` / `yes` (aussi `ok`, `d’accord`, avec ponctuation finale) accepte toutes les recommandations de la ronde. `oui sauf Q3 : interface terminal` (ou `oui, sauf Q3 : …`) / `yes except Q3: terminal interface` accepte le reste et change Q3. Les réponses partielles (`Q1: local; Q2: web`) gardent la même ronde jusqu’à ce que toute sa frontière soit résolue. Q3 doit appartenir à la ronde affichée.

Dans le chat :

```text
/grill Une liste de tâches locale
/grill answer oui sauf Q3 : interface terminal
/grill answer oui
/grill answer j’approuve le plan
```

Dans le terminal, les réponses ordinaires (`oui`, `oui sauf Q3 : …`) sont aussi capturées par l’entretien. Pendant celui-ci, les autres commandes et raccourcis shell sont retenus ; `/aide` ou `/help` donne l’aide de l’entretien, `/exit` ou `/quit` annule et quitte. Annuler rend la main au chat normal.

`/grill cancel` annule. Un seul entretien actif par client et dossier ; il reste en mémoire pour cette session. `/grill-me` conserve sa fonction historique de revue critique du code.

## Headless et réponses reproductibles

Créer un fichier JSON contenant une réponse par entrée, dans l’ordre des rondes. Le premier lancement s’arrête après avoir affiché le plan et son SHA-256.

```json
["oui sauf Q3 : interface terminal", "oui", "oui"]
```

```bash
buddy grill "Une liste de tâches locale" --answers reponses.json
buddy -p "/grill Une liste de tâches locale" --grill-answers reponses.json --grill-lang fr
buddy -p "/grill A local task list" --grill-answers answers.json --grill-lang en --output-format json
```

Après lecture du plan, ajouter une dernière entrée `j’approuve le plan <SHA-256 affiché>` ou `approve plan <SHA-256 affiché>`, puis relancer la même commande. Pour choisir un autre fichier, placer `sous PLAN-grill.md` ou `as PLAN-grill.md` avant l’empreinte. Si le rejeu produit un plan différent, la commande affiche le nouveau plan et demande un nouvel accord.

Le nombre de rondes dépend des décisions et du modèle. En headless, des réponses épuisées, une entrée incorrecte ou une panne sortent en code 1 ; la sortie JSON conserve le plan déjà affiché et un champ `error` en cas d’échec. En interactif, une réponse invalide redemande la saisie. Après une panne du modèle (troncature comprise), les décisions sont conservées : taper `retry` pour réessayer ou `annuler` pour arrêter. Les lignes tapées pendant l’attente du modèle sont mises en file. Entre les rondes, le contexte est reconstruit à partir des décisions courantes et d’extraits de faits déjà lus (au plus 2 000 caractères par fichier, budget total borné par `CODEBUDDY_MAX_CONTEXT` moins la réponse, un caractère compté pour un jeton) ; un chemin déjà lu ou refusé n’est pas relu, et les anciens arbres répétés ne sont pas rejoués. Une ronde qui enchaîne 32 lectures se reprend avec `retry` : la consigne nomme les chemins déjà lus ou refusés. Au plafond de session (128 chemins distincts, 200 tours de modèle ou 40 rondes), `retry` ne rappelle plus le modèle et n’invite plus à reprendre. La fin d’un fichier ne vaut jamais accord. Les fournisseurs API habituels (y compris Ollama) sont disponibles ; les fournisseurs qui délèguent à une CLI externe sont refusés car ils pourraient lancer leurs propres outils. Le modèle est sélectionné par `--model` ou la configuration habituelle.

## Accord et PLAN.md

Quand la frontière est vide, le plan complet est affiché. Répondre exactement `j’approuve le plan` ou `approve plan` autorise uniquement sa création dans `PLAN.md`, au format `# Plan` / `Objective:` utilisé par `buddy dev`. Un simple « oui » à ce stade réaffiche le plan. Un fichier `PLAN.md` existant (ou un lien symbolique) est préservé ; l’écran d’accord le signale. Utiliser `j’approuve le plan sous PLAN-grill.md` / `approve plan as PLAN-grill.md` pour enregistrer à côté (noms acceptés : `PLAN.md` ou `PLAN-<suffixe>.md`, sans répertoire). Un simple accord qui entre en collision conserve l’entretien et propose cette solution. Le plan peut aussi être lu à l’écran puis l’entretien annulé.

Avant l’accord, `Q3: nouvelle réponse` corrige une décision réglée : les réponses aux questions dépendantes sont invalidées et ces questions reposées, puis un nouveau plan est présenté.

Aucune implémentation ne démarre, même après accord. Le moteur ne possède que `grill_read_file` et `grill_list_directory`, confinés au dossier du projet avec la politique existante sur les secrets. Il ne passe jamais par l’exécuteur d’outils de l’agent. YOLO et les permissions automatiques ne donnent pas d’outils supplémentaires. La recherche se ferme après deux erreurs ou six tours de lecture pour demander la ronde avec les faits disponibles. Une réponse JSON vide ou incorrecte bénéficie de deux reprises bornées.

Les graphes cycliques, dépendances absentes, réponses tronquées, changements de décisions déjà réglées par le modèle et boucles de lecture échouent explicitement avec une possibilité de reprise, sauf au plafond de session décrit ci-dessus. Les contenus lus et les événements d’outils sont masqués par le moteur de redaction existant et des règles d’affectation de credentials avant tout envoi au modèle ou événement. L’idée, les réponses, les questions du modèle et le plan ne passent que par les formes à haute confiance (jeton d’API, clé PEM, URL avec mot de passe, Bearer) : une tournure comme « token: JWT » reste lisible. `PLAN.md` contient la liste dédupliquée des fichiers consultés, les décisions et les étapes ; il ne recopie pas les contenus de fichiers.

## Origine

Adaptation du protocole [grilling de Matt Pocock](licenses/matt-pocock-grilling.md), sous licence MIT, avec révision et notice conservées. Le mode est une commande native : aucun skill distant n’est chargé et aucun import ne contourne le pare-feu. Un import manuel de skills reste soumis au parcours normal `buddy skills import` et à ses contrôles.
