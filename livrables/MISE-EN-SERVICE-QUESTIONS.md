# Mise en service des questions — action de l’opérateur après relecture

Rien de cette liste n'a été exécuté dans les services réels. Le canal fonctionne
à l'ouverture de la skill ; les notifications restent une option étudiée avec
deux exemples non exécutables tels quels, sans émetteur automatique dans ce lot.

1. Intégrer la branche Code Buddy après relecture et reconstruire Lisa selon la
   procédure habituelle. Conserver un **seul** serveur propriétaire du canal.
   Poser `CODEBUDDY_ALEXA_QUESTIONS=true` dans l'environnement de ce seul service.
   Garder son port actuel (3000 par défaut), son JWT/appairage Android et les
   réglages précédents. Il doit pouvoir lire la clé HMAC existante sans la
   recopier ni l'afficher. S'il faut un chemin distinct, définir
   `CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE` vers cette même clé.
2. Sauvegarder le récepteur existant sous un nom daté, puis installer
   `recepteur.py`. Deux diffs sont fournis : `recepteur.patch` depuis le fichier
   réel du début de mission ; `recepteur-questions.patch` depuis celui livré au
   lot précédent. Vérifier le bon point de départ avant toute application.
   Poser `CODEBUDDY_ALEXA_QUESTIONS=true` et
   `CODEBUDDY_ALEXA_QUESTIONS_SERVER_PORT=<port actuel Lisa>` sur le service du
   récepteur. `LISA_ENTREE_DOSSIER/questions.json` doit être le fichier désigné
   par `CODEBUDDY_ALEXA_QUESTIONS_PATH` côté Lisa (chemins par défaut concordants).
   N'utiliser aucun autre fichier existant pour cette boîte.
3. Appliquer **un seul** patch LisaMaison : `lisamaison.patch` est cumulatif
   depuis la skill originale ; si le lot précédent est déjà appliqué, prendre
   `lisamaison-questions.patch`. Faire d'abord `git apply --check`, puis
   `git apply`, depuis le dossier de la skill. Ne toucher ni à `lisa_config.py`
   ni au secret. Poser `CODEBUDDY_ALEXA_QUESTIONS=true` dans l'environnement de
   la Lambda ; conserver URL/HMAC et S3 existants. Le lot précédent et sa
   configuration S3 restent nécessaires aux autres intentions.
4. Appliquer `lisa-android-questions.patch` dans le dépôt Android après
   `git apply --check`. Il ajoute aussi `WsQuestionsTest.kt` ; la copie a été
   compilée et ces tests ont été exécutés sous Linux. Construire puis installer
   la version Android par la méthode habituelle du projet. Sans cette mise à
   jour, un ancien Android peut répondre aux confirmations oui/non mais ne
   sait pas retirer une question résolue ailleurs ni afficher les choix info.
5. Redémarrer les deux seuls services concernés. Vérifier que le serveur peut
   créer `questions.json` et son `.owner`, sans lire leur contenu privé dans un
   journal. Un arrêt normal retire `.owner`. Après un crash, vérifier d'abord
   l'absence du PID propriétaire et de tout autre écrivain avant de retirer ce
   seul verrou orphelin. Les demandes pendantes de l'ancien serveur seront
   annulées, jamais rejouées comme des actions.
6. Enregistrer et publier les seuls fichiers modifiés de LisaMaison via
   son hébergement habituel, vérifie le build fr-FR, l'interface APL et le mode
   **Development**. Ce lot n'a effectué aucun push, aucun `ask deploy` et
   aucune modification de Funnel. La skill se teste avec le compte développeur
   existant et un Echo de locale correspondante ; aucune certification publique
   n'est nécessaire pour cette recette privée.
7. Recette : provoquer une demande témoin sans enjeu avec Android connecté ;
   ouvrir Lisa Maison sur Echo Show. Toucher un choix : constater le résultat
   unique et le retrait Android. Refaire en répondant d'abord sur Android :
   l'écran Echo retire ses boutons au prochain rafraîchissement (5 s nominales,
   réseau disponible). Vérifier expiration, téléphone absent, reprise après
   arrêt, et tentative de réponse vocale. Une classe argent doit toujours
   renvoyer au téléphone ; ne pas effectuer d'achat pour éprouver ce refus.

## Option notifications, après la recette du canal

Les fichiers `notifications-manifeste.exemple.json` et
`notification-message.exemple.json` sont des gabarits à compléter, pas des
fichiers à appliquer aveuglément ni un service d'envoi. Reprendre l'ARN Lambda
existant, des dates UTC valides et le seul destinataire de test. Préparer le
scope LWA `alexa::proactive_events` selon la documentation officielle, sans
écrire de jeton dans le dépôt ou les journaux.

Après ajout de la capacité au manifeste de développement, **dans l'application
Alexa, Réglages/Notifications, choisir Lisa Maison et autoriser ses
notifications de test**. Les intitulés exacts de l'application française sont
non vérifiés. Tester uniquement l'endpoint européen de développement :
`https://api.eu.amazonalexa.com/v1/proactiveEvents/stages/development`.
Une notification signale un message ; elle ne garantit pas l'ouverture de la
carte APL. Ouvrir ensuite Lisa Maison pour répondre. L'expiration de l'événement
Amazon (minimum 5 minutes) n'allonge jamais celle de la question (30 s par
défaut). Aucun envoi automatique ni accès au compte n'a été ajouté dans ce lot.

Les sources, quotas vérifiés et inconnues sont dans le rapport du lot,
section « Étude officielle Amazon ».
