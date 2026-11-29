# Alexa : terminal, télécommande et état préparé

Décision du 7 novembre 2026 : Alexa peut répondre et afficher. Elle ne
génère rien et n'exécute aucun ordre. Le cerveau résident prépare les réponses
en dehors du tour Alexa ; la skill ne lit que le disque via le récepteur signé.

## Terminal opt-in

Il faut conserver `CODEBUDDY_ALEXA_INBOX=true` sur **un seul** serveur Lisa et
ajouter `CODEBUDDY_ALEXA_RESPONSES=true`. Sans ce second opt-in, aucun import du
nouveau module ni accès à son fichier ; les sorties voix/Telegram sont conservées.

`CODEBUDDY_ALEXA_RESPONSES_PATH` vaut par défaut
`~/.local/share/lisa-entree-alexa/reponses.jsonl`. Si ce chemin est personnalisé,
le récepteur doit lire le même fichier dans son `LISA_ENTREE_DOSSIER` ; aucun
chemin libre n'est accepté depuis la skill. Le chemin ne doit pas désigner la
boîte ni son état, même par lien. Un seul processus écrit ce fichier.

La réponse est publiée avant les livraisons existantes. Une panne de Telegram
n'efface donc pas la réponse disponible pour Alexa. Les instantanés atomiques
0600 utilisent `atomic-write.ts` : une ligne JSON par `requete`, contenant texte
sans Markdown/balises, 300 caractères Unicode maximum et ordre croissant. Les
64 dernières réponses sont conservées. Une ligne incomplète est ignorée ; les
autres lignes restent lisibles. Aucune boîte d'entrée n'est réécrite.

`DerniereReponseIntent` prend la réponse non dite la plus récente, puis les
précédentes encore présentes aux appels suivants. Le stockage S3 déjà fourni à
la skill doit autoriser GetObject et PutObject sur `lisa-terminal/lectures.json`.
Il ne contient que des empreintes SHA256, jamais de texte ni de requête en clair.
Un PUT conditionnel `IfMatch`/`IfNoneMatch` réserve la parole avant de la rendre :
appels concurrents et sessions nouvelles ne la répètent pas. Sans stockage,
signature, réseau ou état lisible, repli vocal court. Un crash après réservation
peut perdre une parole ; ce n'est pas un accusé d'écoute du haut-parleur.

## Télécommande et état

`FlotteIntent` dépose, via le même POST signé, `destination: flotte`. Le récepteur
écrit `flotte.jsonl` (append-only, 0600), `source: alexa:flotte`, `lu: false`.
Il confirme « C'est transmis à la flotte ». Seul le pilote lira cette boîte ;
aucun lecteur exécutoire n'est ajouté. Tout geste irréversible nécessite une
confirmation de l’opérateur par Telegram. Aucun mécanisme de confirmation n'est
câblé dans ce lot.

`scripts/alexa-etat-court.py` lit les `etat.json` locaux et, si nécessaire,
uniquement le verdict du `RAPPORT.md` voisin. Il compte les lots distincts dont
une étape running a été modifiée depuis moins de six heures ; les lots libérés
par CLOTURE sont exclus. Les deux derniers verdicts PRÊT/NON LIVRÉ de moins de
trois jours sont projetés. Les quotas viennent du cache local, âgé de moins de
15 minutes, et sont rendus comme Quota 1/2/3 avec utilisé/restant et pourcentage.
Aucune collecte de jetons ni commande de quotas/modèle n'est exécutée.

Pour ne pas diffuser noms de clients ou chemins, les noms lisibles viennent
**exclusivement** de `noms-publics.json` relu par l’opérateur. Un exemple est livré ;
les autres lots apparaissent comme « Lot sans nom public ». Les champs libres
des états, journaux, chemins, identifiants et noms de fournisseurs sont exclus.
L'état est préparé toutes les cinq minutes par les unités systemd livrées. Au
bout de 15 minutes sans mise à jour, le récepteur refuse de le présenter comme
actuel. L'APL contient le titre « La flotte » et trois à cinq lignes ; sans APL,
la réponse reste vocale. **Une skill n'accède pas à la caméra de l'Echo Show** :
« yeux » désigne ici la lecture d'état et son affichage, pas une vision du salon.

## Protocole signé

Même URL, même signature HMAC-SHA256 de `horodatage + '.' + corps`, mêmes en-têtes
`X-Lisa-Horodatage` / `X-Lisa-Signature`, fraîcheur cinq minutes et débit 20/min.
La route logique de lecture est un POST contenant exclusivement
`{"lecture":"etat"}` ou `{"lecture":"reponse"}`. Pas de sélecteur de fichier,
pas de GET, aucune écriture sur disque lors d'une lecture. Les chemins acceptés
restent `/alexa/entree` et `/` pour le préfixe retiré par Funnel. Aucun changement
de Funnel n'est nécessaire pour ces textes. Les réponses sont `no-store`.

## Mise en service — à faire par l’opérateur

Après relecture et intégration du code Lisa dans la version servie :

1. Sauvegarder le récepteur existant avec un nom daté, puis appliquer
   `livrables/recepteur.py` dans son dossier réel. Ne pas ouvrir/copier le secret.
   Installer `scripts/alexa-etat-court.py` au même endroit, choisir les noms
   publics à partir de l'exemple, poser les unités `.service` et `.timer` dans
   les unités utilisateur. Le script n'a pas de dossier des lots par défaut :
   écrire `LISA_ALEXA_PARTAGE=<dossier des lots>` dans
   `~/.config/lisa-entree-alexa/env` (fichier privé, hors dépôt, lu par
   l'unité `.service`) ; sans lui, le script s'arrête avec le code 2.
   Exécuter le script une fois puis activer le timer.
   Poser les deux opt-ins ci-dessus sur le seul service Lisa choisi et reconstruire
   sa version avec la procédure habituelle `lisa-frais.sh`.
2. Redémarrer `lisa-entree-alexa` (et le seul serveur Lisa pour son opt-in).
   Vérifier que `etat-court.json` existe sans imprimer de secret.
3. Dans LisaMaison, arbre propre, lancer `git apply --check` puis `git apply`
   sur `livrables/lisamaison.patch`. Le patch contient modèle fr-FR,
   gestionnaires, module terminal, manifeste APL et boto3 1.35.99 pour les PUT
   conditionnels. Vérifier la présence des variables S3 de l'hébergement et les
   droits GetObject/PutObject ; aucun compte ni bucket nouveau n'est prévu.
4. Enregistrer ces seuls fichiers dans LisaMaison puis lancer
   `git push origin master` selon son hébergement existant. Ce lot ne lance
   ni push ni `ask deploy`. Vérifier la construction du modèle fr-FR et le mode
   Development avant la recette ; un push Git ne prouve pas leur réussite.
5. Recette : dicter un nouveau message, attendre que Lisa ait répondu, demander
   « Alexa, demande à Lisa Maison ce que Lisa a répondu », puis redemander
   (pas de répétition). Demander « comment va la flotte » sur Echo Show et sans
   écran, puis « dis à la flotte de vérifier le lot témoin ». Contrôler le dépôt
   dans la boîte flotte et l'absence d'exécution.

## Rejeu isolé

Préparer un HOME/TMPDIR isolé et les dépendances Python dans un environnement du
lot (`ask-sdk-core==1.19.0`, `boto3==1.35.99`). Aucun test n'importe la vraie config.
Le préparateur cherche par défaut `../alexa-skills/LisaMaison`, à côté du dépôt
Code Buddy ; utiliser `--source /chemin/vers/LisaMaison` si la skill est ailleurs.
Dans un export public, ajouter `--patch /chemin/vers/lisamaison.patch` pour lire le patch cumulatif du lot.
Le harnais Python `tests/alexa-terminal` utilisé ci-dessous accompagne le lot privé.

```sh
python3 scripts/alexa-preparer-tests.py --destination _qa/alexa-terminal/rejeu
LISA_SKILL_COPY="$PWD/_qa/alexa-terminal/rejeu" python -m unittest discover -s tests/alexa-terminal -v
npm test -- tests/sensory/alexa-responses.test.ts tests/sensory/alexa-runtime.test.ts \
  tests/sensory/alexa-inbox.test.ts tests/sensory/alexa-conversation.test.ts tests/utils/atomic-write.test.ts
```

Supprimer uniquement la copie créée après essai. Le harnais
`tests/alexa-terminal/live-server.mts` démarre de vrais serveurs Lisa isolés avec
API modèle et Bot API factices en loopback. Il ferme ses propres écouteurs ;
aucun résultat Echo, AWS, Telegram public ou LLM réel n'est déduit de ce banc.
