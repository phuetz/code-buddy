# Buddy Mobile Protocol 1.0 — première livraison serveur

Activation explicite : `CODEBUDDY_BMP=true`. Sans ce drapeau, le serveur conserve ses messages historiques ; aucun magasin BMP n'est chargé. Aucun port, route HTTP ou adresse d'écoute ajouté. `buddy server` garde son défaut `127.0.0.1`.

Cette livraison traite **le texte** : contrat, capacités, conversations durables, flux fournisseur, annulation et replay. Le parcours photo de la tranche M de l'étude n'est pas livré. `tus-skeleton.ts` contient uniquement un profil et un manifeste JPEG/PNG testés : aucune route tus, aucun octet transféré, `mediaUpload:false` et `MEDIA_NOT_READY` pour toute référence média. Aucun code ni dépendance du produit exclu du socle.

## Authentification

Sur le `/ws` existant, envoyer `authenticate` avec `{token}`. Un jeton BMP doit être signé HS256 avec `CODEBUDDY_BMP_JWT_SECRET` (au moins 32 caractères, **distinct** de `JWT_SECRET`). Le serveur ne délivre pas ces jetons : leur émission par appairage reste à intégrer. Ne jamais transmettre cette clé au téléphone.

Claims stricts requis :

```json
{
  "iss": "codebuddy-bmp",
  "aud": "buddy-mobile",
  "sub": "principal-opaque",
  "tenantId": "espace-opaque",
  "deviceId": "appareil-opaque",
  "jti": "jeton-unique",
  "scopes": ["bmp:conversation"],
  "iat": 1793500000,
  "exp": 1793503600
}
```

`iat` ne peut pas être futur ; `exp` doit être futur et supérieur à `iat`. `CODEBUDDY_BMP_REVOKED_JTIS` permet de refuser une liste de `jti` séparés par virgules (espaces retirés, entrées vides ignorées), à l'authentification et pendant la connexion. Une révocation en cours de processus est observée aux messages, aux fragments et par contrôle chaque seconde. Ce réglage d'exploitation ne remplace pas un futur service d'appairage/révocation.

Un ancien JWT admin/API n'accède pas au contrat BMP. Un JWT BMP n'accorde aucune portée historique : `chat`, outils, flotte et approbations restent inaccessibles. La signature distincte empêche aussi son emploi sur les routes REST historiques. Les applications chat à trois et MySoulmate ne sont pas encore acceptées.

## Contrat

Tous les messages clients BMP ont l'enveloppe stricte `{type,id,requestId,payload}` : identifiants de 1 à 128 caractères ASCII alphanumériques ou `_.:-`. Chaque requête reçoit ses réponses corrélées par `requestId`. Les événements du journal portent un `id` stable `conversationId:cursor`, conservé au replay ; les autres réponses portent un UUID.

Commencer après `authenticated` par :

```json
{
  "type": "bmp.hello",
  "id": "evt-1",
  "requestId": "req-1",
  "payload": { "appId": "buddy-mobile", "versions": ["1.0"], "extensions": [] }
}
```

`bmp.ready` annonce version, fonctions et limites. Seule `1.0` est négociée. Une mineure inconnue n'est pas supposée compatible. Extensions inconnues : `UNSUPPORTED_EXTENSION`. Types inconnus : `UNKNOWN_TYPE`. Champs supplémentaires/droits/auteurs forgés : `INVALID_PAYLOAD`. Aucun traitement métier pour une version refusée.

Après hello, chaque payload contient `version:"1.0"` et `appId:"buddy-mobile"` :

| Requête                      | Champs supplémentaires                                                 | Réponse                                                         |
| ---------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------- |
| `bmp.capabilities.set`       | `catalogVersion:"1.0"`, `capabilities:[]`                              | `bmp.capabilities.accepted`                                     |
| `bmp.conversation.open`      | `conversationId` facultatif                                            | `bmp.conversation.opened` (instantané)                          |
| `bmp.conversation.subscribe` | `conversationId`, `cursor` entier ≥ 0                                  | replay, puis `bmp.conversation.subscribed` et événements futurs |
| `bmp.message.create`         | `conversationId`, `clientMessageId`, `purpose:"conversation"`, `parts` | `bmp.message.accepted`, réponse progressive                     |
| `bmp.response.cancel`        | `conversationId`, `responseId`                                         | `bmp.response.cancelled`                                        |
| `bmp.sync.ack`               | `conversationId`, `cursor`                                             | `bmp.sync.acknowledged`                                         |

Le catalogue téléphone reconnaît `text.stream`, `camera.photo`, `media.upload.resumable`. Seul `text.stream` est autorisé actuellement. Une fonction inconnue ou répétée est refusée. Aucun outil téléphone n'est appelé.

Une partie texte : `{type:"text",text:"Bonjour"}`. Pas de rôle ni auteur clients. Le serveur crée l'identifiant du fil. La recherche d'un fil s'effectue uniquement dans la partition authentifiée `(aud,tenantId,sub)` ; tout objet absent/interdit donne `OBJECT_NOT_FOUND`. Un `deviceId` différent du même principal partage ses fils, pas ceux d'un autre utilisateur.

ACK métier **après** remplacement atomique et `fsync` du fichier privé. Même `clientMessageId` et contenu : mêmes identifiants, aucun nouvel appel IA. Contenu différent : `IDEMPOTENCY_CONFLICT`. L'idempotence est par conversation. Le flux émet `bmp.response.started`, des `bmp.response.text.delta` indexés à partir de zéro, puis un seul terminal `completed`, `failed` ou `cancelled`. Les fragments viennent du fournisseur, sans découpage d'une réponse finale. Le client doit dédupliquer le replay par identifiant d'événement et curseur.

Le fournisseur et le modèle proviennent de la configuration serveur habituelle (`CODEBUDDY_PROVIDER` et la variable de modèle de ce fournisseur : `OLLAMA_MODEL`, `OPENAI_MODEL`, `GROK_MODEL` pour xAI). Le client BMP ne peut pas les modifier. Le chemin texte n'instancie pas d'agent : aucun outil, aucune invite agent, aucune récupération mémoire ou donnée d'un autre utilisateur. Le repli inter-fournisseur est désactivé pour cet appel. La politique de traitement et la sélection du modèle vision devront être affichées par la future interface photo.

ACK, capacités, annulation et reprise ne passent pas derrière une génération longue dans la file historique. Un fil a une génération active au maximum, quatre par compte. Annulation/fermeture/expiration interrompent le transport fournisseur et suppriment les fragments tardifs. Délai maximal d'une génération : 180 s. Une réponse interrompue par un arrêt brutal du processus devient `failed/INTERRUPTED` à la reprise ; elle n'est jamais relancée implicitement.

## Persistance et limites

Un fichier par partition sous `$HOME/.codebuddy/bmp/` (dossier 0700, fichiers 0600, nom SHA256). Les sauvegardes sont protégées par verrou inter-processus et refus des copies périmées. Pas de migration de schéma. Le magasin n'est pas chiffré au repos.

Limites : 32 fils/compte, 64 messages/fil, 16 000 caractères/message, 8 parties/message, 256 fragments ou 64 000 caractères/réponse. Journal borné aux 512 derniers événements par fil. Curseur périmé/futur : `bmp.sync.reset_required` ; rouvrir le fil pour obtenir l'instantané puis reprendre au curseur fourni. `bmp.sync.ack` valide le curseur ; le client doit conserver durablement le sien. La suppression/export des fils et la politique de rétention sont à ajouter avant une utilisation durable à grande échelle.

## Vérification réelle

Depuis ce dépôt, avec un petit modèle déjà installé sur l'Ollama local :

```bash
work=$(mktemp -d "${TMPDIR:-/tmp}/bmp-live.XXXXXXXX") || exit 1
HOME="$work/home" \
BMP_LIVE_QA="$work/rejeu" \
BMP_LIVE_MODEL='<modèle local installé de 4B maximum>' \
node scripts/verify-bmp-live.mjs
```

Choisir un nouveau dossier de rejeu : le script refuse d'écraser `buddy-server.log`. Il lance le vrai CLI, génère des clés éphémères sans les journaliser, joue le cycle WebSocket, vérifie plusieurs fragments, la déduplication, l'annulation, le replay et l'isolation entre deux identités synthétiques. Il arrête uniquement son propre groupe de processus et vérifie la fermeture du port.

À venir : transfert tus effectif et ACL médias, décodage/hash et quotas photo, modèle vision explicite, module client outbox/transfert/synchronisation, intégration PWA/Kotlin, appairage BMP, tests de redémarrage électrique et Android/iPhone réels. Audio continu, vidéo, PDF, actions et notifications restent hors de cette livraison.

## Durcissement sécurité (novembre 2026)

Le magasin prend un verrou fichier par partition avant chaque sauvegarde et refuse
une copie chargée avant l'écriture d'un autre processus. Le client reçoit un échec,
jamais un ACK pour une écriture écrasée. Recharger avant de réessayer. Un verrou
occupé ou laissé par un arrêt brutal échoue fermé ; ne le retirer manuellement
qu'après avoir arrêté tous les écrivains et vérifié le fichier. Le chiffrement au
repos reste hors périmètre : conversations JSON en clair, permissions 0700/0600.

Sur `/ws`, `maxConnections` borne les connexions dès la négociation HTTP (503 au-delà).
Les messages applicatifs `ping`, `stop` et `session.detach` exigent l'authentification
(le mode serveur sans authentification garde son identité locale automatique).
Les pings applicatifs sont limités à 60/minute par connexion, indépendamment du chat.
Les trames de contrôle WebSocket et le heartbeat transport conservent leur rôle.

Le squelette tus refuse les `clientUploadId` hors `[A-Za-z0-9_-]{1,128}`.
`BMP_TUS_PROFILE.diskQuotaBytes` vaut 256 Mio par compte : contrat inactif,
à brancher avant toute allocation. Il n'y a toujours aucune route d'upload.

## Appairage Android historique

`buddy pair` accepte HTTP sur loopback. Hors loopback, employer une URL `https:`.
Les routes `/api/auth/device/*` refusent les requêtes réseau HTTP (403), avant
l'accès au magasin. HTTPS direct est accepté ; derrière un terminateur TLS,
configurer les proxys de confiance Express précisément pour que `req.secure`
reflète HTTPS. Un simple `X-Forwarded-Proto` d'un client non approuvé ne suffit pas.
Les requêtes loopback portant des en-têtes de proxy ne sont pas des accès directs.

Exception d'exploitation explicite : `CODEBUDDY_ALLOW_INSECURE_DEVICE_PAIRING=true`
sur **la CLI et le serveur** autorise HTTP réseau. Le code d'appairage et le JWT
voyagent alors en clair ; réserver cette option à un réseau dont le risque est accepté.
Les autres valeurs et l'absence de variable n'activent pas l'exception.

L'émission du JWT appareil exige un secret d'au moins 32 caractères, sinon 503.
Le secret historique `change-me-in-production` reste refusé. `getJwtSecret` n'est
pas modifié : production exige toujours une variable non vide pour le serveur
historique, et développement génère toujours une clé éphémère si elle manque.
Un serveur historique avec clé courte peut démarrer, mais ne peut plus émettre de
JWT appareil. Ce choix conserve les clients/tests historiques tout en fermant
l'escalade par appairage ; renforcer toute l'authentification historique est un lot distinct.

Le journal JSON masque `token`, `access_token` et `code` dans les paramètres de
requête, y compris leurs valeurs répétées ou structurées, sans modifier la requête.

Recette sécurité sans appel de modèle :

```bash
work=$(mktemp -d "${TMPDIR:-/tmp}/bmp-security.XXXXXXXX") || exit 1
HOME="$work/home" \
BMP_SECURITY_QA="$work/rejeu" \
node scripts/verify-bmp-security-live.mjs
```

Ce banc lance deux vrais processus CLI sur loopback avec un HOME jetable :
appairage ECDSA, secret court refusé (503), secret de 32 caractères accepté (200),
faux proxy HTTPS refusé, révocation avec espaces, authentification des contrôles,
80 pings et 101 connexions. Les codes/JWT/clés ne figurent pas dans la trace.
Il ne remplace pas un essai TLS/Android/réseau réel.
