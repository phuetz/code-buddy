# Passerelle des canaux

`buddy channels start --config <channels.json>` et le serveur embarqué utilisent
`registerAIMessageHandler`. L'appairage et les listes d'accès précèdent les politiques
et le prétraitement. Aucun compte ou jeton n'est créé par ces branchements.

## Transports

IRC utilise `options.server`, `options.port`, `options.nick`, `options.channels`
(tableau), `options.useTLS` ; `token` sert de mot de passe serveur. Feishu utilise
`options.appId`, `token` (secret d'application), et éventuellement
`options.verificationToken`, `options.encryptKey`, `options.baseUrl`. Les valeurs
sensibles peuvent être résolues par le stockage chiffré de jetons existant.

Feishu envoie réellement par REST ; la réception demande le SDK Lark optionnel déjà
pris en charge par l'adaptateur. Sans lui, son statut indique l'absence de réception.
Synology Chat reste explicitement refusé.
En privé sur IRC, la destination de réponse est le pseudo de l’expéditeur. Chaque
message reçoit une clé du mécanisme d’isolation de session existant : les réglages
d’Alice ne s’appliquent pas à Bob avec la portée par défaut `per-channel-peer`.

## Flux et texte final

`CODEBUDDY_CHANNEL_STREAM_EDITS=true` active l'API de flux de l'agent et l'édition du
même message sur Telegram, Discord et Slack. `getChannelPolicy` décide si les éditions
sont possibles, borne les aperçus et impose un délai minimal, au moins 1,5 s par défaut.
`StreamingChunker` transmet les fragments en mode `char` sans troncature : les éditions
cumulent ces fragments, contrairement à un envoi de messages séparés. Le découpage et
le rendu du texte final restent ceux de la plateforme. Les notices internes de
contexte et d’usage sont filtrées avant le chunker et dans l’éditeur avec le même
filtre que l’API SSE ; elles ne sont jamais des aperçus de réponse.

Les tours soumis aux contrôles relationnels ou à la revue montrent une indication de
préparation ; seul le texte final validé est livré. Les aperçus et les notices d’attente sont éphémères : ils ne sont jamais placés
dans la file hors ligne. Une reconnexion ne rejoue que les réponses en attente.

## Conversations

`/stop` annule le tour et les tours déjà en attente de cette conversation, et suspend
son objectif. Une annulation ne prétend pas défaire un effet d'outil déjà exécuté.
Le tour suivant attend la fin du précédent. `/new` interrompt l'ancienne conversation
et ouvre une nouvelle session ; les anciennes sessions sont conservées. Le pointeur
est écrit avec le mode 0600 sous `~/.codebuddy/channel-sessions/` (dossier 0700).

`/goal <texte>`, `/goal status|pause|resume|clear` utilisent le gestionnaire d'objectifs
avec la clé de conversation. Après chaque réponse livrée, le juge existant peut
programmer un tour supplémentaire, dans son budget. `/goal resume` réactive l'objectif ;
un message suivant relance les tours. Le juge est sérialisé avec les autres tours.

## Approbations

`CODEBUDDY_CHANNEL_APPROVAL_BUTTONS=true` ajoute Approuver/Refuser aux demandes sur
Telegram, Discord et Slack. Telegram exige une identité propriétaire et une
correspondance de l'expéditeur (discussion privée ou liste autorisée). Discord/Slack
exigent `options.approvalOwners`, tableau explicite d'identifiants propriétaires.
La liste `allowedUsers` seule n'accorde pas ce rôle sur Discord/Slack.

Le rappel passe par le même gestionnaire que `/approve <id>` et `/deny <id>`.
Le propriétaire, la conversation d'origine, l'identifiant et l'expiration sont
vérifiés. Une demande en cours ne part que vers sa conversation d'origine.

## Politiques et préparation

`CODEBUDDY_CHANNEL_INBOUND_POLICY=true` applique `GroupSecurityManager.shouldProcess`
et, dans les messages directs, `DMPolicyEngine.evaluate`, après l'appairage. Le
comportement de groupe par défaut de ce moteur exige une mention ; les groupes
configurés par l'API du serveur partagent le même singleton. Les décisions autres
que `allow` ne lancent pas l'agent. Les actions DM avancées attendent un parcours
dédié (voir le document des décisions).

Le prétraitement local des URL/médias est actif par défaut, avec ses événements
`message:received` / `message:preprocessed`. Il n'ajoute aucun appel réseau ni faux
texte de transcription. Les mécanismes photo et voix réels restent ceux des adaptateurs.

## Hors ligne

`CODEBUDDY_CHANNEL_OFFLINE_QUEUE=true` installe `OfflineQueue` sur chaque canal
qu'enregistre le gestionnaire, y compris les réponses directes de l'agent. Quand le
statut du canal est déconnecté, le résultat porte `queued: true`, `success: false` ;
la réponse ne déclenche pas un second envoi de repli et n'est pas enregistrée comme
vue par l'utilisateur. La reconnexion rejoue dans l'ordre, conserve les entrées
refusées et retire seulement celles dont le transport confirme le succès.

Capacité : 100 enveloppes par canal ; une file pleine refuse le nouvel élément sans
effacer les anciens. La file est en mémoire, perdue à l'arrêt ; ce n'est pas un registre
durable ni une garantie d'envoi unique si un transport perd l'accusé de réception.
Une erreur de transport avec un statut toujours connecté n'est pas rejouée implicitement.
