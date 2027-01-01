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
Il confirme « C'est transmis à la flotte ». La boîte conserve la demande
pour lecture humaine. Le récepteur n’exécute aucune action.

Un service externe prépare le nombre de tâches actives, les deux derniers
résultats récents et les quotas en cache. Les noms affichés doivent être
approuvés par l’opérateur. Un libellé générique remplace tout nom inconnu.
Les champs libres
des états, journaux, chemins, identifiants et noms de fournisseurs sont exclus.
Le service actualise l’état toutes les cinq minutes. Au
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

Le récepteur, la skill et le service de préparation ne font pas partie de
l’export public. Sauvegarder la configuration avant toute intervention,
sans ouvrir ni copier les secrets. Limiter les deux options au serveur choisi.
Vérifier la fraîcheur de l’état, les droits de lecture et d’écriture du
stockage et la construction du modèle fr-FR en mode Development.

Dicter un nouveau message, attendre que Lisa ait répondu, demander
   « Alexa, demande à Lisa Maison ce que Lisa a répondu », puis redemander
   (pas de répétition). Demander « comment va la flotte » sur Echo Show et sans
   écran, puis « dis à la flotte de vérifier la tâche de test ». Contrôler le dépôt
   dans la boîte flotte et l'absence d'exécution.

## Rejeu isolé

Utiliser un profil et un répertoire temporaire isolés.

```sh
npm test -- tests/sensory/alexa-responses.test.ts tests/sensory/alexa-runtime.test.ts \
  tests/sensory/alexa-inbox.test.ts tests/sensory/alexa-conversation.test.ts tests/utils/atomic-write.test.ts
```

Ces tests ne valident ni Echo, ni AWS, ni Telegram en production, ni un modèle réel.
