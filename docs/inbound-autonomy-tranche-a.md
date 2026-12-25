# Entrées contrôlables — brique 5, tranche A

Activation explicite au démarrage : `CODEBUDDY_INBOUND_AUTONOMY=true`. Toute autre valeur garde les surfaces et filtres historiques. Ne pas activer durablement avec des contenus réels avant la recette des briques 4/6a.

## Contrôle de conversation

Sur Telegram, Discord et Slack, `/stop` et `/new` sont interceptés avant la FIFO. L'identité doit être celle du propriétaire reconnu (allowlist statique ou identité propriétaire Telegram existante) ; le pairing seul ne suffit pas. Une commande ne vaut jamais approbation d'un outil.

Le contrôle est isolé par plateforme, compte de bot, conversation et fil. La génération est capturée dès l'arrivée, avant les attentes de pairing/import. `/stop` annule son signal, dispose l'agent sans apprentissage de la réponse interrompue et annule les entrées déjà reçues pour cette génération. Un fournisseur qui répond malgré l'annulation ne peut plus envoyer ni persister sa réponse. Un nouveau tour peut ensuite reprendre l'historique déjà livré. `/new` fait le même arrêt et affecte un nouvel identifiant de session ; l'ancien historique reste conservé, séparé. Le pont vocal ne réinjecte pas l'ancien historique dans cette session neuve.

Le signal atteint le chemin séquentiel du véritable exécuteur et le fournisseur, ainsi que le profil compagnon existant. Sur échec/timeout, la génération et ses entrées en attente sont invalidées, l'agent est évincé ; une attente de règlement distant ne bloque pas cette invalidation. Le registre de contrôle est local au processus et borné à 2048 conversations (refus au-delà). Le nouvel identifiant de `/new` est écrit atomiquement avant l’accusé de réception dans `~/.codebuddy/inbound-sessions.json` (0600, répertoire créé 0700). Après redémarrage, la conversation reprend ce nouvel historique. Un registre illisible est refusé au lieu de rouvrir silencieusement l’ancien historique.

Un rejet de tour envoie une réponse d’échec avant d’invalider la génération, sauf si `/stop` ou le timeout l’a déjà invalidée. Le démon choisit ce gestionnaire quand l’option est active, y compris avec le WebSocket : il ne démarre pas simultanément le pont de canaux A2A. Un verrou par empreinte plateforme/jeton sous `~/.codebuddy/inbound-pollers/` empêche un second poller dans les processus partageant ce HOME. Aucun jeton n’est écrit ; un verrou dont le PID est mort est repris, un verrou illisible est refusé. Des HOME distincts sur plusieurs machines ne partagent pas ce verrou.

## Entrée interne authentifiée de robots

Les filtres bots Discord et Slack restent fermés, option active comprise. Aucun nouveau webhook ni listener réseau n'est ajouté.

L'API interne `createAuthenticatedInboundRobotIntake` de `src/commands/handlers/channel-handlers.ts` raccorde `InboundRobotGuard` au gestionnaire habituel, avant toute construction d'agent. L'opérateur fournit le canal, une destination de conversation fixe, l'identité locale, les clés des robots de confiance et un chemin d'état privé **partagé par les deux robots et les instances concernées**. La source doit aussi être autorisée par la politique/pairing habituels du canal. Les robots n'obtiennent aucune autorité slash, ni le rôle d'approbateur.

Le producteur interne utilise `signInboundRobotEvent`, hors du modèle. HMAC-SHA256 signe une représentation canonique versionnée de `from`, `to`, `conversation`, `eventId`, `hop`, `issuedAt` et `body`. Clés : au moins 32 octets, fournies par la configuration sûre de l'opérateur, jamais par un prompt ou une sortie LLM. Le producteur propage et incrémente lui-même le hop authentifié ; un modèle ne signe et ne fixe jamais ces métadonnées.

Garanties de la garde :

- hop entier 1 à 3 ; valeur absente, illisible, modifiée sans nouvelle signature ou supérieure à 3 : refus ;
- destinataire local obligatoire ; nos propres messages et sources inconnues : refus ;
- événement signé âgé de moins de 60 secondes, jamais daté du futur ;
- 5 admissions par minute pour la paire **non orientée** de robots et la conversation ;
- anti-écho exact du corps et anti-rejeu de l'identifiant pendant 5 minutes, isolés par paire/conversation ;
- réservation persistée atomiquement **avant** l'agent, conservée même si celui-ci échoue ;
- fichier 0600, répertoire créé 0700 ; état ne contenant que des empreintes et horodatages, borné à 4096 réservations ;
- état corrompu/illisible, recul d'horloge, saturation ou verrou concurrent : refus fermé, sans crédit neuf.

L'exclusion interprocessus utilise une création exclusive de verrou. Un verrou laissé par un crash n'est jamais effacé automatiquement : arrêter les instances concernées, vérifier l'état puis faire intervenir l'opérateur pour lever le verrou. Cette réserve conserve les quotas ; elle n'implémente pas une reprise automatique après boot. Un retour `accepted` désigne une admission, pas une livraison durable de résultat.

## Vérification reproductible sans compte

Les tests ajoutés sont `tests/channels/inbound-robot-guard.test.ts`, `tests/channels/inbound-control-adapters.test.ts`, les cas de contrôle/intake dans `tests/commands/channel-ai-handler.test.ts` et le cas d'annulation séquentielle dans `tests/agent/execution/agent-executor.test.ts`.

`tests/channels/fixtures/inbound-autonomy-live.ts` fait tourner le vrai gestionnaire, l'agent, l'exécuteur et le SDK avec un transport SSE factice en mémoire : aucun serveur, compte ou modèle distant. Fournir un HOME privé, un dossier QA **neuf** via `QA_ARTIFACTS`, l'option active, un fournisseur de fixture via `CODEBUDDY_PROVIDER=grok`, `GROK_API_KEY=qa-fixture`, `GROK_BASE_URL=http://127.0.0.1:19999/v1`, `GROK_MODEL=qa-inbound-fixture` et désactiver MCP/télémétrie/revue de fond. Exécuter `node --import tsx tests/channels/fixtures/inbound-autonomy-live.ts`. Les journaux JSONL comptent les requêtes réellement reçues au transport SDK, les aborts, les dispose et les refus après un second processus.

Le témoin historique `tests/channels/fixtures/inbound-legacy-witness.ts <sortie.json>` capture surfaces, messages, filtres bots et fichiers. L'application témoin doit avoir un HOME distinct de celui de LM Resizer, pour ne pas comparer les propres bases SQLite de l'outil de mesure.

Hors tranche : politique groupe/DM, webhook durable, livraison persistante et reprise des travaux après boot. La recette présente ne prouve aucun échange Telegram/Discord/Slack externe.
