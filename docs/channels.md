# Channels

Code Buddy supports 20+ messaging channels for remote interaction.

## Supported Channels

| Channel | Transport | Key Features |
|:--------|:----------|:-------------|
| **Terminal** | Native CLI (Ink/React) | Default interface |
| **HTTP API** | REST + WebSocket | OpenAI-compatible API |
| **WebChat** | HTTP + WebSocket | Built-in browser UI |
| **Telegram** | Bot API | Pro features, scoped auth, CI watcher, rich media |
| **Discord** | Bot integration | Slash commands, guild support |
| **Slack** | Bolt framework | Events, Block Kit formatting |
| **WhatsApp** | Baileys | QR pairing, media, reconnect |
| **Signal** | signal-cli REST API | Polling, groups |
| **Google Chat** | Workspace API | JWT auth, webhook events |
| **Microsoft Teams** | Bot Framework | OAuth2, adaptive cards |
| **Matrix** | matrix-js-sdk | Threads, media; no E2EE |
| **DingTalk** | Custom robot webhook | Text/markdown messages, HMAC-signed webhooks |
| **WeCom** | Group robot webhook | Text/markdown messages, group mentions |
| **Weixin/WeChat Official Account** | Customer service API | Text messages to OpenID recipients |
| **QQ** | OneBot v11 HTTP | Private/group messages through a QQ bot gateway |
| **IRC** | TCP/TLS (RFC 1459/2812) | SASL auth, TLS, multi-channel, auto-reconnect |
| **Feishu/Lark** | REST out + optional Lark SDK in | Interactive cards, reasoning hooks; real-time inbound via the optional `@larksuiteoapi/node-sdk` WSClient (install it + app creds) |
| **Synology Chat** | Webhooks | Incoming/outgoing webhooks |
| **ntfy** | HTTP POST | Push notifications to self-hosted or ntfy.sh topics |
| **LINE** | Messaging API | Rich messages |
| **Nostr** | WebSocket relays (NIP-01) | Decentralized, auto-reconnect; BIP-340 Schnorr signing — publishes with a configured key |
| **Zalo** | OA API | Vietnam market |
| **Mattermost** | WebSocket + REST | Self-hosted Slack alternative, auto-reconnect |
| **Nextcloud Talk** | HTTP long-poll + REST | On-premise collaboration, auto-reconnect |
| **Twilio Voice** | TwiML | Voice calls |
| **iMessage** | AppleScript | macOS only |
| **Twitch** | IRC-based | Chat integration |
| **Gmail** | Pub/Sub | Webhook notifications |

> **Transport classes & auto-reconnect (2026-06-14).** Adapters with a persistent
> connection — Discord, Slack, Telegram, WhatsApp, Signal, Matrix, iMessage, and
> (added 2026-06-14) IRC, Nostr, Mattermost, Nextcloud Talk — are wired to a shared
> `ReconnectionManager` (exponential backoff + jitter) and auto-reconnect on drop.
> REST/webhook adapters (DingTalk, QQ, ntfy, LINE, Teams, Google Chat, …) have no
> socket to reconnect. Live delivery on any platform still requires that platform's
> token/account.

Matrix does not initialize a crypto backend. `enableEncryption: true` is rejected before loading the SDK or connecting. Do not use this adapter for a room that requires end-to-end encryption.

At startup and after reconnecting from a sync error, Matrix creates a new client
and waits for it to finish its initial sync before passing live messages to the
agent. Messages delivered in that initial history are skipped, including those
sent while the bot was stopped or disconnected. Synapse caches `/sync` responses
(2 minutes by default) per request, filter included. Each new client therefore
sends a sync filter of its own, which excludes an account data type that nobody
sends. This prevents the homeserver from serving the initial history of a
previous process or client and then replaying the messages that followed it.
Each start adds one filter to the bot's account on the homeserver.

As a second safeguard, the bot skips any message whose `unsigned.age` shows that
the homeserver received it before the new client started listening. The age is a
duration computed by the homeserver, so a clock difference between the bot and
the server does not matter. Synapse does not provide this age for events received
over federation, so this check applies to messages from the bot's homeserver.
Within a running process, the bot also remembers the last 1,000 message IDs it
passed on and does not pass them on again. When the SDK client itself resumes
with its existing sync token after a network error, the first recovered batch
can contain messages sent during the outage. The channel skips that batch's
messages, including federated events without `unsigned.age`. It resumes
delivering messages after the SDK reports `SYNCING`.

When the bot joins a new room after that sync, including through `initialRooms`
or an invitation accepted by `autoJoin`, it skips messages from before its own
join. Within the batch that delivers the join, messages from the bot's homeserver
must have a server timestamp strictly later than the join. For other homeservers,
the join must precede the message in the same SDK timeline. Once the SDK has
finished processing that batch, the room is open, and later batches are newer
than the join. This holds even when a limited batch replaces the timeline without
the join. If the join appears only in the room state of its batch, without the
join event in the timeline, messages from other homeservers in that batch cannot
be told apart from history, so they are skipped. Later messages are processed
normally.

## If a reply is missing after a restart

The shared conversation journal marks a message as consumed before generating
and sending the reply. This also applies when the channel retries a message
recovered from a pending copy. If Code Buddy stops between those steps, the
channel can deliver the same message again and receive no reply. Code Buddy
skips that message ID to avoid running the request twice.

Check whether the requested action already took effect. If you still need a
reply, **send your request as a new message** so it gets a new message ID.

## Starting a Channel

```bash
buddy --channel telegram        # Start with Telegram (polling stays alive)
buddy --channel discord         # Start with Discord
buddy channels start --type telegram   # same Telegram start, explicit subcommand
# buddy daemon start launches the HTTP server; Telegram intake there is opt-in
# via CODEBUDDY_SERVER_CHANNEL_INTAKE=true (otherwise use --channel / channels start).
```

## DM Pairing (Access Control)

### Group mentions and persisted settings

Telegram/Discord/Slack group senders must first pass the sender allowlist or prior
pairing check. Unknown group senders on these channels are ignored, including when the allowlist is
empty; a group message never initiates pairing. A mention cannot grant access.

For an authenticated bot, group mention gating uses its actual identity:
Telegram `@username` from `getMe`, Discord `<@id>` / `<@!id>` from READY, and Slack
`<@id>` from `auth.test`. Generic aliases such as `@buddy` are not accepted unless
they are the bot's identity or explicitly configured. The owner must mention the
bot in these groups by default; private messages do not require a mention.

A reply to one of the bot's own messages also addresses it: on Telegram (Telegram
also delivers such replies to a bot in privacy mode), except the implicit link a
forum topic adds to every post, and on Discord (a reply to the bot, or a message
whose mention entities include the bot). This only lifts the mention requirement:
the sender check, blocklist and rate limit still apply. Slack thread replies are
not treated this way; mention the bot. The Slack adapter applies mention gating to
private channels and group DMs (`is_group` / `is_mpim`), not to public channels,
where only the sender check applies.

For other channels, or when no native bot identity is available, mention gating
is off by default rather than guessing an alias. Blocklists, group activation,
rate limits and sender authentication remain independent of this choice.

Persist the policy per channel in `.codebuddy/channels.json` (run `buddy trust` once in
a project folder; `~/.codebuddy/channels.json` needs nothing) and restart intake:

```json
{
  "channels": [{
    "type": "telegram",
    "enabled": true,
    "allowedUsers": ["101"],
    "options": {
      "groupSecurity": { "requireMention": false }
    }
  }]
}
```

The token still comes from the configured credential source. To enable mention
gating for a channel without a native bot identity, use
`"groupSecurity": { "requireMention": true, "mentionPatterns": ["@salon-bot"] }`
inside its `options`. Explicit patterns replace the derived patterns. These
settings are loaded from disk by the normal channel factory, not only stored in
the process's group singleton. Invalid option types are rejected. An explicit
runtime per-group setting takes priority over the channel's mention defaults.

### Pairing commands

Prevents unauthorized users from consuming API credits:

1. Unknown user messages the bot and receives a **6-character pairing code** (expires in 15 min)
2. Bot owner approves via CLI: `buddy pairing approve ABC123`
3. User is added to the persistent allowlist

Security: rate limiting (5 failed attempts triggers 1-hour block), per-channel allowlists, admin bypass.

```bash
buddy pairing status             # Pairing system status
buddy pairing list               # All approved users
buddy pairing pending            # Pending requests
buddy pairing approve <code>     # Approve by code
buddy pairing add <id>           # Manually add user
buddy pairing revoke <id>        # Revoke access
```

## Send Policy

Rule-based deny/allow per channel, chatType, keyPrefix, and peerId. Runtime overrides via `/send on|off|inherit`. Configured in `src/channels/send-policy.ts`.

## Companion Gateway Inbox

For OpenClaw-style human-channel operation, Code Buddy keeps the channel layer
separate from automatic action. `recordCompanionGatewayMessage()` can accept
messages from enabled companion channels and records them into a local review
queue:

```text
.codebuddy/companion/gateway-inbox.json
```

Each item includes source channel, thread, sender, redacted preview, priority,
proposed action, and safety flags. Raw message text is not stored in the inbox,
token-like strings are redacted, and `canAutoDispatch` is always `false`.
Cowork renders the same queue in `Buddy companion -> Gateway inbox` through the
read-only `companion.gateway.inbox` IPC handler. A queued item can be converted
locally into a draft-only `buddy autonomous-code --task-file ... --require-approval`
task through `companion.gateway.draft`; the draft is written under
`.codebuddy/companion/gateway-drafts/` and is not dispatched automatically. A
prepared task can then create a safe Fleet handoff JSON through
`companion.gateway.fleetDraft`; that file contains the `fleet.dispatch` input
with `dispatchProfile=safe` and `privacyTag=sensitive`, but still does not call
`fleet.dispatch`. Cowork can launch that handoff only after the operator clicks
`Launch Fleet` and confirms the native approval dialog; the launch reuses the
central `fleet.dispatch` path and still does not send an outbound channel reply.
After Fleet review, Cowork can prepare a separate `Reply draft` for the same
gateway item through `companion.gateway.outboundReplyDraft`. The reply draft is
written as `.codebuddy/companion/gateway-drafts/*.reply.json`, requires a
reviewer name, stores only a redacted content preview, sets
`readyToSend=false`, and does not create a channel outbox entry.
The final send step is separate: `companion.gateway.sendOutboundReply` requires
the final reply text again, an `approvedBy` value, and
`liveDeliveryConfirmed=true` for live delivery. It delegates to
`executeSendMessage`, so previews and live sends both write the standard
`.codebuddy/messages/outbox.jsonl` record and live sends pass through
`SendPolicyEngine` before any channel adapter is contacted.
For OpenClaw-style lifecycle supervision, `buildCompanionGatewayLifecycleReport`
combines the companion gateway profile, inbox, draft/Fleet/reply state and
standard message outbox into one secret-safe report. Cowork renders the same
report as `Gateway lifecycle`, showing enabled/ready/attention counts, queued
work, reply drafts and outbox health without raw inbound text or credential
values.
`buildCompanionGatewayAdminPlan` adds the next supervised-ops layer: it turns
the lifecycle report and `.codebuddy/messages/outbox.jsonl` into a dry-run admin
plan with suggested channel start/stop/reconnect commands, queue/reply actions
and replayable delivery diagnostics. The plan deliberately sets
`executesChannelAdmin=false`, includes no raw message content, and Cowork renders
it as `Gateway admin` so operators can inspect the required actions before
running any live adapter or outbound delivery.
For live adapter control, `executeCompanionGatewayAdminAction` supports only
`enable`, `disable`, `start`, `stop`, and `reconnect`. It first verifies that the
requested action is present in the current admin plan, then requires
`approvedBy` plus `liveAdminConfirmed=true`, and finally appends a redacted
`.codebuddy/companion/gateway-admin.jsonl` execution record. Cowork exposes this
through `Execute` buttons on executable `Gateway admin` actions and prompts the
operator before the IPC call.

Validation:

```bash
npm test -- tests/companion-gateway.test.ts
cd cowork && npm test -- tests/hermes-surfaces-ipc.test.ts
cd cowork && npm test -- tests/companion-gateway-fleet-launch.test.ts
```

This is intentionally a supervised inbox and handoff flow, not an OpenClaw-style
unrestricted remote executor. Gateway replies are now explicit and policy-gated:
drafting proves review intent, while sending requires a separate approval and
uses the normal channel outbox path.

## Message Preprocessing

4-stage inbound pipeline:
1. **Media detection** -- identify attached files and images
2. **Audio transcription** -- STT for voice messages
3. **Link extraction** -- pull URLs from text
4. **Content enrichment** -- fetch and summarize linked content

## Telegram (Deep Dive)

Telegram is the most feature-rich channel. Setup:

1. Create a bot with [@BotFather](https://t.me/BotFather)
2. Set `TELEGRAM_BOT_TOKEN` or configure in `.codebuddy/settings.json` (object) or `.codebuddy/channels.json` (array)
3. Start: `buddy --channel telegram` or `buddy channels start --type telegram`

Voice notes from `sayNow` (reminders, `CODEBUDDY_VOICE_TO_TELEGRAM=true`) reuse `TELEGRAM_BOT_TOKEN` when `CODEBUDDY_SENSORY_ALERT_TOKEN` is unset, and still need `CODEBUDDY_SENSORY_ALERT_CHAT` (your numeric chat id).

**Deployment modes**: Polling (default, works behind NAT) or Webhook (lower latency).

**Supported message types**: text, images, audio, video, documents, stickers, locations, contacts, inline buttons, reply threads, typing indicators.

**Pro features** (lazy-loaded via `src/channels/pro/`):

| Feature | Description |
|:--------|:------------|
| Scoped Authorization | Tiered: `read-only` -> `write-patch` -> `run-tests` -> `deploy` |
| Diff-First Mode | Preview code changes before applying (Apply/Full Diff/Cancel buttons) |
| Run Tracker | Step-by-step timeline with cost, duration, artifacts |
| CI Watcher | GitHub Actions / GitLab CI / Jenkins alerts with "Fix it" auto-agent |

## Slack Block Kit

`SlackBlockBuilder` fluent API converts markdown responses to Slack Block Kit format. Pass custom blocks via `channelData.slack.blocks` in `OutboundMessage`.

## Feishu Cards

Interactive approval/launcher cards, reasoning stream hooks, identity-aware headers, and full thread context support.

## Channel Configuration

Configure channels in `.codebuddy/settings.json`:

```json
{
  "channels": {
    "telegram": {
      "type": "telegram",
      "token": "123456:ABC-DEF...",
      "adminUsers": ["your_telegram_user_id"]
    },
    "discord": {
      "type": "discord",
      "token": "discord-bot-token",
      "allowedGuilds": ["guild-id"]
    }
  }
}
```

### Widgets HTML Telegram (Bot API 10.4, opt-in)

`CODEBUDDY_TELEGRAM_WIDGETS=true` active les cartes dans les conversations privées.
Sans cette variable, les envois et abonnements aux updates restent inchangés.
Une carte de run affiche étape, catégorie d’outil, durée, coût et statut final ;
les changements sont regroupés, espacés d’au moins une seconde et sérialisés.
La réponse finale de l’agent reste un message texte. Le suivi est également
conservé dans le RunTracker accessible par `/runs`.

Les confirmations shell/fichier et les aperçus diff-first peuvent employer une
carte Approuver / Refuser / Voir le diff. La confirmation est liée à l’utilisateur,
la conversation, le message et l’expiration ; la décision scoped-auth est consommée
avant tout travail asynchrone. La décision shell/fichier conserve la portée du
RemoteApprovalService. Voir le diff envoie le diff existant dans la conversation ;
le bouton est masqué en absence de diff. Pour shell/fichier, « Voir l’opération »
renvoie le nom de l’outil et le résumé de la demande au seul utilisateur autorisé,
après masquage des secrets reconnus. Cette réponse privée ne rejoint jamais
`chat_data`. Une description trop longue déclenche le parcours historique complet
plutôt qu’une approbation sur un résumé tronqué. Les cartes expirées sont mises à
jour à la prochaine requête de leur propriétaire ; un rejeu conserve la décision
finale. Les traces terminales restent bornées par `maxApprovalRecords` et
`approvalRetentionMs`, sans tâche de fond. Ni arguments, ni contenu des fichiers,
ni chemins ne sont placés dans le HTML ou l’état des cartes.

Le HTML est fixe ; seul `chat_data` change. Le bot vérifie les octets UTF‑8 et
zlib niveau 9 avant envoi (32 768 / 4 096), les états/réponses (1 024) et les
requêtes (64). L’accusé de réception précède une application potentiellement
longue. Telegram impose cinq requêtes par cinq secondes et une réponse sous
quinze secondes. La compression Node peut différer de quelques octets de la
référence Python de Telegram : conserver une marge pour les gabarits personnalisés ;
un rejet serveur emprunte le même repli. Les widgets ne sont pas transférables en production.

Les gabarits et limites sont dans `src/config/data/telegram-widgets.json`.
Une surcharge partielle stricte est lue dans `~/.codebuddy/telegram-widgets.json`,
ou le fichier indiqué par `CODEBUDDY_TELEGRAM_WIDGETS_CONFIG`. Les valeurs hors
plafonds Telegram et les clés inconnues sont refusées ; une configuration ou un
envoi invalide déclenche le repli, avec un seul avertissement par canal.

Telegram ne fournit pas au bot la capacité widget du client. Les anciens clients
voient la légende et les boutons inline de la carte d’approbation, qui passent par
la même garde ; la réponse finale du run reste lisible en texte. Les groupes
restent sur le parcours historique. Un échec d’envoi d’approbation envoie un nouveau
message au format historique ; un échec de suivi envoie son statut final en texte.

Recette réelle réservée au pilote : arrêter d’abord l’autre poller de ce bot,
fournir `TELEGRAM_BOT_TOKEN` et `TELEGRAM_CHAT_ID` dans l’environnement, puis
lancer `scripts/essai-widgets-telegram.sh`. Ce script envoie deux cartes réelles,
simule une décision sans exécuter de commande et n’affiche jamais le jeton.
Tester un client récent et un ancien client ; relancer ensuite le poller habituel.
