# Code Buddy 2 — mémoire, apprentissage et coopération

<p align="center">
  <a href="https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/assets/code-buddy-architecture.svg"><img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.0/docs/assets/code-buddy-architecture.svg" width="900" alt="Code Buddy 2 : les interfaces, le moteur agentique, les outils et les fournisseurs, et la boucle qui transforme une idée en amélioration"/></a>
</p>

Code Buddy peut conserver des informations utiles, proposer des leçons, réutiliser des skills et évaluer des variantes de code. Ces mécanismes agissent sur le contexte et les artefacts du système ; ils ne réentraînent pas les poids du modèle.

Pour l’installation et les autres usages, consulter le [README principal](README.md). Cette présentation thématique en français, qui n’est pas une traduction intégrale du README principal, accompagne le [guide technique et ses preuves de source](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/learning-mechanisms.md).

## Version de ce dépôt

Ce dépôt contient la **version 2.4.0**. L’installation npm utilise la dernière
version publiée, qui reste 2.2.0 tant que 2.4.0 n’est pas publiée : `npm view @phuetz/code-buddy version`.
La commande `buddy --version` indique la version réellement installée. Voir le
[changelog](CHANGELOG.md) pour les changements depuis 2.2.0.

## Versions précédentes

Le candidat 2.3.0, jamais publié sur npm et compris dans 2.4.0, durcit le bac à sable et les skills importés, rend l’édition de fichiers explicite sur les cas ambigus, stabilise le cache du prompt et accepte la gamme Claude 5.5 ; ses changements et leurs limites figurent dans le [changelog](CHANGELOG.md) et les [notes 2.3.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.3.0.md). La version 2.2 ajoute la connexion OAuth à ElevenLabs hébergé via MCP, fiabilise les commandes en script (interruption headless en code 130, `mcp add-json --yes`) et affiche le thème effectif dans `/status` ([notes 2.2.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.2.0.md)). La version 2.1 ajoutait un catalogue explicite de ressources, la recherche RagChat avec citations de pages, l’import de configurations MCP et un pont A2A JSON-RPC limité aux échanges texte documentés. Elle corrige aussi des problèmes de sessions terminal, de mémoire par fournisseur, de diagnostic de configuration et d’interface Cowork. Les [notes de version](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.1.0.md) détaillent les limites : pas de reprise automatique des tâches après panne, pas de compatibilité universelle ni de garantie de qualité OCR.

```sh
npm install -g @phuetz/code-buddy@latest
buddy --version
buddy doctor --offline
```

La CI impose Linux, macOS et Windows avec Node.js 22 et 24 (minimum requis : Node.js >= 22.23.4). Cowork reste une installation distincte du paquet npm CLI.

Les graphiques SVG optionnels utilisent `d3-node` et `jsdom`. Avec jsdom 31, ils
prennent en charge Node 22.x dès 22.23.4, Node 24.x dès 24.15.0 et Node 26 ou supérieur.

### Installer l’archive locale avec npm 11 sous Linux

Pour installer l’archive produite par `npm pack` dans un préfixe neuf, npm 11
applique la politique de scripts du poste. Sur Linux x64, les onze paquets
ci-dessous demandent un script d’installation. Cette commande limite
l’autorisation à cette installation et fait échouer npm si une dépendance
supplémentaire demande un script. Le premier élément, `file:$archive`,
autorise le contrôle de version Node de l’archive locale par son chemin.

```sh
archive="$PWD/phuetz-code-buddy-2.4.0.tgz"
prefix="$PWD/prefix-buddy"
mkdir -p "$prefix/lib/node_modules"
scripts='better-sqlite3,node-pty,tesseract.js,tree-sitter,tree-sitter-bash,tree-sitter-typescript,tree-sitter-javascript,usearch,onnxruntime-node,protobufjs'
ONNXRUNTIME_NODE_INSTALL=skip npm install -g --prefix "$prefix" \
  --strict-allow-scripts --allow-scripts="file:$archive,$scripts" "$archive"
"$prefix/bin/buddy" --version
"$prefix/bin/buddy" doctor --offline
```

`ONNXRUNTIME_NODE_INSTALL=skip` sélectionne les bibliothèques ONNX déjà
livrées pour le CPU et évite le téléchargement des composants CUDA depuis
NuGet. Pour une installation hors ligne, ajouter `--offline` et préparer
le cache npm avec les métadonnées et les archives des dépendances. Si une
extension native doit être compilée, prévoir Python, make, un compilateur
C++ et les en-têtes de la version de Node utilisée.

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

`CODEBUDDY_SELF_IMPROVE=true` conserve le mode proposition. La valeur `auto-apply`, ou l’autorisation explicite prévue par la commande concernée, permet de garder les changements validés. La voie `improve` portant sur la couche apprise et la voie `evolve` portant sur le code doivent être distinguées.

`buddy evolve list` et `buddy evolve review IDENTIFIANT` permettent d’examiner des variantes. Le moteur travaille dans des worktrees et ne fusionne pas automatiquement. Sa référence [DGM de Sakana](https://sakana.ai/dgm/) exprime une inspiration de méthode ; les performances publiées par Sakana ne sont pas des résultats de Code Buddy. Un score hors ligne reste limité au benchmark utilisé.

## Coopérer et explorer plusieurs pistes

Le Council peut répartir des rôles complémentaires, évaluer les réponses et les synthétiser. [Fugu, développé par Sakana AI](https://sakana.ai/fugu-release/) ; son modèle d’orchestration entraîné se distingue du conducteur déterministe actuellement présent dans Code Buddy.

Le moteur de raisonnement propose ToT/MCTS avec des budgets de recherche. `/think status` permet d’inspecter le réglage. Une consigne de raisonnement injectée par un middleware ne prouve pas qu’un arbre de recherche a été exécuté. Les références [ToT](https://arxiv.org/abs/2305.10601), [RethinkMCTS](https://arxiv.org/abs/2409.09584) et [MCTSr](https://arxiv.org/abs/2406.07394) sont explicitées dans le guide ; aucune équivalence de benchmark n’est annoncée.

Le [guide de flotte](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fleet-guide.md) explique les échanges entre pairs et leurs limites.

Le gain se vérifie sur une tâche concrète : référence avant changement, actions capturées, résultat, coût et régressions. La présence du code, son activation et son bénéfice observé sont trois constats différents.

## Portée des preuves

Le guide d’apprentissage a initialement été relu sur le candidat `01fc0dbd3` le 14 septembre 2026. Ce contrôle historique ne constitue pas la validation de la version 2.1.0 ; consulter les [notes de version](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.1.0.md) et les contrôles du commit publié pour identifier cette livraison.

## Licence

Code Buddy est distribué sous Business Source License 1.1 ; les conditions applicables, les usages autorisés et la date de changement figurent dans [LICENSE](LICENSE).
