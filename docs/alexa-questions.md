# Questions communes Android / Echo Show

Décision du 7 novembre 2026 : une question part vers les deux appareils.
La première réponse gagne ; toucher l'Echo Show est une confirmation humaine,
y compris pour une opération irréversible. Aucune confirmation à la voix.
Les achats et l'argent restent hors Alexa.

## Activation et contrat

`CODEBUDDY_ALEXA_QUESTIONS=true` active la fonctionnalité sur **un seul** serveur
Lisa, sur le récepteur livré et dans la Lambda. Sans cette variable : aucun
accès à la boîte questions, aucun nouveau champ WS, aucune demande à l'ouverture
de la skill. Le pont de confirmation historique reste utilisé.

La surface native Android est déjà le profil `agent` authentifié avec la portée
`tools` sur `/ws`, même sans `CODEBUDDY_MOBILE_PWA`. Le lot réutilise
`ConfirmationService.setWsApprovalBridge`, `confirmation_required` et
`confirmation_response`. Il ajoute `confirmation_resolved` pour le retrait,
`questions_pending` pour la reprise et l'annonce conditionnelle
`authenticated.payload.sharedQuestions=true`. Un socket doit avoir reçu la
question pour répondre ; les contrôles de révocation/expiration JWT restent ceux
du gestionnaire WS. Le patch Android est indispensable pour les choix et le
retrait ; un ancien client sait encore répondre oui/non aux confirmations.

La question contient `id` UUID, `texte` (300 caractères), `choix` (2–4
identifiants + libellés de 80 caractères), `expiresAt` (millisecondes Unix) et
`classe` : `info`, `confirmation`, `irreversible`, `argent`.
`ask_user_question` publie les questions à choix unique séquentiellement ; les
choix multiples sont refusés explicitement. Les réponses gardent les libellés
originaux dans le résultat de l'outil.

Les appelants de `ConfirmationService` peuvent fournir `questionClass` depuis
le code de confiance. Les outils fichiers connus ont une classe déduite du
risque. Les outils arbitraires shell/réseau non classés sont conservativement
traités comme `argent` (téléphone uniquement). Un veto supplémentaire détecte
les termes d'achat/paiement dans les options ; ce filtre lexical ne remplace
pas la classification de l'appelant. Une classe reçue dans la réponse est
toujours refusée. `info` ne confère aucun droit d'exécuter une action.

## Boîte et arbitrage

Chemin par défaut : `~/.local/share/lisa-entree-alexa/questions.json`, surcharge
`CODEBUDDY_ALEXA_QUESTIONS_PATH`. Utiliser un fichier dédié, jamais une boîte ou
un état existant. Le récepteur lit `questions.json` dans `LISA_ENTREE_DOSSIER` :
les deux chemins doivent désigner le même fichier. Un instantané versionné
contient les questions, leur statut et la première réponse, au plus 128
enregistrements dont 64 en attente. Les consommateurs Alexa ne voient que la
projection de la première question pendante et non expirée.

Un seul `QuestionHub` sérialise lecture/modification/écriture/notification.
`atomic-write.ts` écrit en 0600 avec synchronisation et renommage durable.
L'accusé et la résolution de l'action arrivent après cette écriture.
Un fichier `.owner` ouvert exclusivement refuse un deuxième écrivain.
L'arrêt normal libère ce verrou. Après un crash, **vérifier que le PID
inscrit n'existe plus et qu'aucun serveur du canal ne tourne**, puis retire ce
seul `.owner` orphelin. Les anciennes questions pendantes sont annulées au
redémarrage ; aucune continuation exécutoire n'est restaurée depuis le disque.
Une réponse déjà enregistrée reste définitive même si son accusé se perd.

Expiration : `CODEBUDDY_MOBILE_CONFIRM_TIMEOUT_MS` (30 s par défaut, maximum 24 h
dans ce canal). Identifiant inconnu, choix absent, expiration et double réponse
ne déclenchent aucune action. Alexa refuse toujours `argent`, même au toucher,
et refuse la voix sauf `info`. La skill ne transforme jamais oui/non en réponse
à une question ; pour `info`, elle accepte seulement un choix numéroté dans la
session qui porte déjà l'identifiant de la question.

## Transport et affichage

Le POST public reste `/alexa/entree` (ou `/` après retrait du préfixe Funnel).
Lecture : `{"lecture":"questions"}`. Réponse :
`{"question":"<uuid>","choix":"yes","mode":"toucher"}`.
Même signature HMAC-SHA256 sur `horodatage + '.' + corps`, mêmes en-têtes
`X-Lisa-Horodatage` et `X-Lisa-Signature`, fraîcheur cinq minutes, débit 20/min.
La lecture n'écrit rien. Une réponse est relayée avec **les octets et la
signature originaux**, sur loopback vers le port Lisa configuré par
`CODEBUDDY_ALEXA_QUESTIONS_SERVER_PORT` (3000 par défaut), route
`/api/alexa/questions/reponse`. Le serveur vérifie indépendamment le HMAC,
limite la taille à 4096 octets et le débit à 60/min. Sa clé vient du fichier
existant ou de `CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE` ; aucun secret en variable
publique, en réponse, ni dans les traces. Pas de second port Lisa ouvert.

À l'ouverture ou sur « quelles sont les questions », la skill affiche les
boutons APL. Seul un `UserEvent` provenant du `TouchWrapper`/`Press`, avec le
token de document correspondant, produit le mode tactile signé. L'écran ne
laisse pas le micro en écoute. Sans écran, la question est lue et la skill dit
« Réponds sur ton téléphone ». La classe argent n'a jamais de boutons Alexa.

Le document consulte son état toutes les cinq secondes lorsqu'il reste
affiché. Si Android a répondu, il remplace les boutons par « Question déjà
répondue ou expirée ». Ce retrait dépend du réseau et du cycle de vie APL ;
l'arbitrage côté serveur est immédiat. Un minuteur local masque les boutons à
l'expiration, même si l'actualisation échoue. Android/PWA retirent aussi les
questions expirées localement. Si un rafraîchissement réseau échoue, la skill
retire les boutons et renvoie vers le téléphone.

`image_document` est seulement un gabarit APL Image HTTPS. Aucun média ni URL
réelle n'est exposé, aucune route Funnel n'est ajoutée. Le test utilise
`media.example.invalid`. AudioPlayer et VideoApp sont étudiés dans le rapport,
sans les activer ni ajouter de lecture audio/vidéo.

## Livrables et rejeu

`livrables/lisamaison.patch` est cumulatif depuis la skill originale du début
du lot précédent. Ne pas l'appliquer sur une skill déjà patchée. Pour cette
dernière, utiliser `lisamaison-questions.patch` après vérification.
`recepteur.patch` part du récepteur réel non modifié ;
`recepteur-questions.patch` part du récepteur livré au lot précédent.
`lisa-android-questions.patch` est préparé depuis le dépôt Android de référence,
sans modification de celui-ci. Le guide de mise en service détaillé est dans
le partage du lot, `auteur/livrables/MISE-EN-SERVICE.md`.

Préparer une copie minimale de la skill (jamais `lisa_config.py`) :
le dossier source par défaut est `../alexa-skills/LisaMaison`, à côté du dépôt
Code Buddy. L'option `--source /chemin/vers/LisaMaison` permet un autre emplacement.
Dans un export public, fournir le patch cumulatif du lot avec `--patch /chemin/vers/lisamaison.patch`.

```sh
python3 scripts/alexa-preparer-tests.py --destination _qa/alexa-questions/rejeu
LISA_SKILL_COPY="$PWD/_qa/alexa-questions/rejeu" python -m unittest discover -s tests/alexa-questions -v
npm test -- tests/server/shared-questions.test.ts tests/server/shared-question-bridge.test.ts tests/server/alexa-question-route.test.ts tests/server/mobile-confirmation.test.ts
```

Le harnais démarre de vrais serveurs locaux avec clé et JWT fictifs et ferme
ses propres écouteurs. Il n'utilise aucun compte, modèle, Telegram, Alexa ou
service en marche. Les copies sources QA doivent être supprimées après rejeu.

Pour le rendu navigateur, lancer `node tests/alexa-questions/mobile-render.mjs`
avec `CODEBUDDY_QUESTIONS_QA_DIR` pointant vers un dossier de preuves existant.
Le script démarre son propre Xvfb. Il utilise le Chromium de la version installée
de Playwright (`npx playwright install chromium` avec un HOME isolé pour le préparer).
`CODEBUDDY_QA_CHROMIUM` permet de choisir un autre exécutable ; une valeur absente
ou vide garde le navigateur géré par Playwright.
