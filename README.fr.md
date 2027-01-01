# Code Buddy 2 — mémoire, apprentissage et coopération

<p align="center">
  <a href="https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/assets/code-buddy-architecture.svg"><img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.1/docs/assets/code-buddy-architecture.svg" width="900" alt="Code Buddy 2 : les interfaces, le moteur agentique, les outils et les fournisseurs, et la boucle qui transforme une idée en amélioration"/></a>
</p>

Code Buddy peut conserver des informations utiles, proposer des leçons, réutiliser des skills et évaluer des variantes de code. Ces mécanismes agissent sur le contexte et les artefacts du système ; ils ne réentraînent pas les poids du modèle.

Pour l’installation et les autres usages, consulter le [README principal](README.md). Cette présentation thématique en français, qui n’est pas une traduction intégrale du README principal, accompagne le [guide technique et ses preuves de source](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/learning-mechanisms.md).

## Installation

```sh
npm install -g @phuetz/code-buddy@latest
buddy --version
buddy doctor --offline
```

Ce dépôt contient la **version 2.4.1**. La commande npm demande la dernière
version publiée sans imposer la version de ce dépôt. Vérifiez la version
publiée avec `npm view @phuetz/code-buddy version`.
La commande `buddy --version` indique la version réellement installée. Voir le
[changelog](CHANGELOG.md) pour les changements depuis 2.2.0,
les [notes 2.4.1](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.1.md) et les [notes 2.4.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.0.md).

La CI teste Linux (Ubuntu 24.04) et Windows sur les demandes de fusion vers `main` et `develop`. Les envois sur ces branches et les demandes venant d’une branche `publication/*` ajoutent macOS. La matrice utilise Node.js 22 et 24 (minimum requis de 22.23.4). Cowork reste une installation distincte du paquet npm CLI.
`buddy doctor` émet un avertissement de sécurité en dessous de 22.24.0 sur Node 22
et de 24.24.0 sur Node 24.

Les graphiques SVG optionnels utilisent `d3-node` et `jsdom`. Avec jsdom 31, ils
prennent en charge Node 22.x dès 22.23.4, Node 24.x dès 24.15.0 et Node 26 ou supérieur.

Pour tester le paquet construit depuis les sources, voir
[Installer l’archive locale avec npm 11 sous Linux](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/install-archive-npm.fr.md).

## Ce qui reste d’une session à l’autre

La mémoire de projet se trouve notamment dans `.codebuddy/CODEBUDDY_MEMORY.md`, la mémoire utilisateur dans `~/.codebuddy/memory.md`. Leur contenu peut rejoindre le prompt dans les limites et selon la portée du contexte actif. Les leçons constituent une autre couche : une session substantielle peut proposer des candidatures, à examiner avant qu’elles deviennent des leçons actives.

```bash
buddy lessons candidate list
buddy lessons list
buddy lessons search "profil"
buddy lessons context
```

Exemple d’usage : conserver une convention de tests du dépôt, puis proposer une leçon après un diagnostic utilisant le mauvais profil. Le rapprochement avec [Manus](https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus) concerne le contexte externalisé et les observations d’erreurs, pas une copie de son système interne.

## Des procédures réutilisables et contrôlables

Les skills décrivent comment mener une tâche. Le système sait proposer des skills authored et consolider des procédures qui se recouvrent. Il conserve les skills épinglés et refuse les pertes de couverture détectées. Ces contrôles textuels doivent être complétés par une utilisation réelle de la procédure.

`buddy improve skills-list` inspecte les procédures authored. `buddy improve skills-consolidate` prévisualise une consolidation et peut appeler un modèle. Son option `--apply` demande explicitement l’installation et l’archivage ; son contrat diffère de celui des commandes génératives voisines.

## Améliorer les artefacts, puis évaluer les variantes de code

Les commandes `buddy improve cycle`, `tools`, `skills`, `strategies` et `loop` proposent
des changements par défaut. Pour les conserver après validation sur une exécution,
utilisez `CODEBUDDY_SELF_IMPROVE=true` avec `--apply`. Sans la variable, ces commandes
refusent `--apply`.
**`CODEBUDDY_SELF_IMPROVE=auto-apply` peut conserver les changements validés même sans `--apply`.**
Dans ce cas, `cycle` et `loop` ne créent pas de commit Git pour les leçons.
Ces commandes agissent sur les données apprises. Les variantes de code relèvent de `evolve`.

`buddy evolve list` et `buddy evolve review IDENTIFIANT` permettent d’examiner des variantes. Le moteur travaille dans des worktrees et ne fusionne pas automatiquement. Sa référence [DGM de Sakana](https://sakana.ai/dgm/) exprime une inspiration de méthode ; les performances publiées par Sakana ne sont pas des résultats de Code Buddy. Un score hors ligne reste limité au benchmark utilisé.

## Coopérer et explorer plusieurs pistes

Le Council peut répartir des rôles complémentaires, évaluer les réponses et les synthétiser. L’orchestration de Code Buddy suit des règles déterministes. [Fugu, développé par Sakana AI](https://sakana.ai/fugu-release/), utilise un modèle entraîné pour cette tâche.

Le moteur de raisonnement propose ToT/MCTS avec des budgets de recherche. `/think status` permet d’inspecter le réglage. Une consigne de raisonnement injectée par un middleware ne prouve pas qu’un arbre de recherche a été exécuté. Les références [ToT](https://arxiv.org/abs/2305.10601), [RethinkMCTS](https://arxiv.org/abs/2409.09584) et [MCTSr](https://arxiv.org/abs/2406.07394) sont explicitées dans le guide ; aucune équivalence de benchmark n’est annoncée.

Le [guide de flotte](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/fleet-guide.md) explique les échanges entre pairs et leurs limites.

Le gain se vérifie sur une tâche concrète : référence avant changement, actions capturées, résultat, coût et régressions. La présence du code, son activation et son bénéfice observé sont trois constats différents.

## Portée des preuves

Le guide d’apprentissage a initialement été relu sur le candidat `01fc0dbd3` le 14 septembre 2026. Ce contrôle historique ne constitue pas la validation de la version 2.4.1 ; consulter les [notes de version](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.1.md) et les contrôles du commit publié pour identifier cette livraison.

## Versions précédentes

Le candidat 2.3.0, jamais publié sur npm et compris dans 2.4.0, durcit le bac à sable et les skills importés, rend l’édition de fichiers explicite sur les cas ambigus, stabilise le cache du prompt et accepte la gamme Claude 5.5 ; ses changements et leurs limites figurent dans le [changelog](CHANGELOG.md) et les [notes 2.3.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.3.0.md). La version 2.2 ajoute la connexion OAuth à ElevenLabs hébergé via MCP, fiabilise les commandes en script (interruption headless en code 130, `mcp add-json --yes`) et affiche le thème effectif dans `/status` ([notes 2.2.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.2.0.md)). La version 2.1 ajoutait un catalogue explicite de ressources, la recherche RagChat avec citations de pages, l’import de configurations MCP et un pont A2A JSON-RPC limité aux échanges texte documentés. Elle corrige aussi des problèmes de sessions terminal, de mémoire par fournisseur, de diagnostic de configuration et d’interface Cowork. Les [notes de version](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.1.0.md) détaillent les limites : pas de reprise automatique des tâches après panne, pas de compatibilité universelle ni de garantie de qualité OCR.

## Licence

Code Buddy est distribué sous Business Source License 1.1 ; les conditions applicables, les usages autorisés et la date de changement figurent dans [LICENSE](LICENSE).
