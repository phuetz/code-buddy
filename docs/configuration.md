# Configuration

## Fichier TOML

`buddy config set`, `buddy config patch` et `buddy config unset` modifient le fichier utilisateur hors session. `--dry-run --json` imprime un rapport `ok`, `operations`, `checks`, `errors` et passe par les mêmes contrôles que l'écriture. Une clé inconnue est refusée. `buddy config validate` vérifie les variables d'environnement et le TOML actif. `buddy config schema` imprime le schéma JSON du TOML et des variables d'environnement. L'exemple commenté, généré depuis ce schéma, est `docs/config.toml.example`. Une référence `${env:NOM}` est enregistrée telle quelle et résolue seulement à l'usage. Chaque écriture valide tourne `.bak`, `.bak.1` et `.last-good`. Une écriture refusée laisse le fichier actif en place et dépose `.rejected.*`.

`buddy doctor --fix` restaure `.last-good` quand le fichier actif est illisible ou refusé.
Arrêter les processus concernés au préalable. [Risque de téléchargement d’un modèle Ollama et de suppression de fichiers `.lock` et `.pid` sans confirmation](install.md#before-automatic-repairs).

## Sortie de recherche dans le code

La pagination et les extraits de l'outil `search` utilisent le gestionnaire TOML
existant : fichier utilisateur, projet, puis profil actif. Réglages facultatifs :

```toml
[tool_config.search.settings]
pageSize = 20
excerptMaxChars = 200
fileNameLimit = 100
```

Sans réglage, les trois bornes réutilisent `SEARCH_CONFIG.MAX_RESULTS` (100),
sans nouvelle constante ni second fichier utilisateur. L'exemple ci-dessus
réduit la taille des pages et augmente la longueur des extraits. Ces trois réglages sont validés à l'usage :
entiers positifs sûrs, clés inconnues refusées ; une table invalide est ignorée
en entier avec un avertissement. Redémarrer la session après une modification.
`max_results` remplace la taille de page pour un appel, dans la limite existante
`SEARCH_CONFIG.MAX_RESULTS`. `offset` poursuit les résultats capturés. Le plafond
des noms et une capture texte incomplète sont annoncés ; dans ce cas le total est
une borne inférieure et il faut réduire le périmètre pour obtenir les résultats
non capturés. `search_multi` et les recherches de dépôts gardent leur format.

## Politiques par domaine

`buddy policy check`, `buddy policy repair` et le constat `Domain policy` de `buddy doctor` comparent la configuration à un fichier de politique. Le résultat est un DIAGNOSTIC NON APPLIQUÉ : il ne change ni la passerelle, ni les canaux, ni l'écriture MCP, ni le bac à sable, ni les approbations. Réparer n'écrit que des clés ; ces clés ne sont pas lues par les exécuteurs.

| Domaine | Statut |
| --- | --- |
| gateway | diagnostic |
| channels | diagnostic |
| mcp | diagnostic |
| sandbox | diagnostic |
| exec | diagnostic |

## Environment Variables

### Required

| Variable | Description |
|:---------|:------------|
| `GROK_API_KEY` | xAI API key (default provider) |

### Provider Keys

| Variable | Provider |
|:---------|:---------|
| `ANTHROPIC_API_KEY` | Anthropic (Claude) |
| `OPENAI_API_KEY` | OpenAI (GPT) |
| `GOOGLE_API_KEY` | Google (Gemini) |
| `MISTRAL_API_KEY` | Mistral AI |
| `GROQ_API_KEY` | Groq |
| `TOGETHER_API_KEY` | Together AI |
| `FIREWORKS_API_KEY` | Fireworks AI |
| `OPENROUTER_API_KEY` | OpenRouter |
| `NOVITA_API_KEY` | NovitaAI |
| `GLM_API_KEY` / `ZAI_API_KEY` | z.ai / GLM |
| `KIMI_API_KEY` / `MOONSHOT_API_KEY` | Kimi / Moonshot |
| `MINIMAX_API_KEY` | MiniMax |
| `DASHSCOPE_API_KEY` | Alibaba / DashScope |
| `DEEPSEEK_API_KEY` | DeepSeek |
| `HF_TOKEN` | Hugging Face router |
| `NVIDIA_API_KEY` | NVIDIA NIM |
| `STEPFUN_API_KEY` | StepFun |
| `GITHUB_COPILOT_TOKEN` / `COPILOT_GITHUB_TOKEN` | GitHub Copilot |
| `OLLAMA_HOST` | Ollama (default: localhost:11434) |
| `VLLM_BASE_URL` | vLLM server URL |
| `CODEBUDDY_NETWORK_MODELS` | Liste explicite de modèles réseau au format `modele@https://hote/v1,…`; aucun hôte réseau n'est découvert ou présélectionné |
| `AWS_BEDROCK_REGION` / `AWS_REGION` | AWS Bedrock region |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | AWS Bedrock credentials |
| `AZURE_OPENAI_ENDPOINT` | Azure OpenAI endpoint |
| `AZURE_OPENAI_API_KEY` / `AZURE_OPENAI_AD_TOKEN` | Azure OpenAI credentials |

### Search and Tools

| Variable | Description |
|:---------|:------------|
| `BRAVE_API_KEY` | Brave Search API |
| `EXA_API_KEY` | Exa neural search |
| `PERPLEXITY_API_KEY` | Perplexity AI search |
| `SERPER_API_KEY` | Google Search via Serper |
| `FIRECRAWL_API_KEY` | Firecrawl search/scrape tools |
| `MORPH_API_KEY` | Fast file editing |
| `PICOVOICE_ACCESS_KEY` | Porcupine wake word detection |
| `FAL_KEY` / `FAL_API_KEY` | fal.ai — vidéo/image FAL + train LoRA Krea 2 (`buddy lora train cloud`) |

### Media / ComfyUI / LoRA

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CODEBUDDY_IMAGE_PROVIDER` | Backend `image_generate` (`chatgpt`, `comfyui`, `openai`, `xai`, `fal`) — sélection automatique : `comfyui` si URL/fallback configuré, sinon `chatgpt` ($0, backend Codex `gpt-image-2`) si connecté via `/login chatgpt` sans clés cloud, sinon repli `openai` | provider-dependent |
| `CODEBUDDY_CHATGPT_IMAGE_TIMEOUT_MS` | Timeout en ms pour la génération d'images ChatGPT / Codex | `180000` (3 min) |
| `COMFYUI_URL` | Endpoint ComfyUI pour génération | `http://127.0.0.1:8188` |
| `COMFYUI_ROOT` | Racine ComfyUI (install LoRA `models/loras`) | auto-detect |
| `CODEBUDDY_LORA_TRAIN` | Opt-in train cloud LoRA Krea 2 (upload + coût fal) | unset (off) |
| `CODEBUDDY_LORA_INFER_CHECKPOINT` | Checkpoint Comfy prioritaire pour selfies/image (monostack vs train) | unset → `CODEBUDDY_IMAGE_MODEL` / `sd_turbo` |
| `CODEBUDDY_LISA_FEWSHOT_EVERY` | Injecter les exemplars xAI anti-dilution tous les N tours voix (0=off) | `4` |
| `AI_TOOLKIT_DIR` | Chemin AI-Toolkit pour `buddy lora train local` / `train-local.sh` | unset |
| `CODEBUDDY_LISA_SELFIE` | Interception vocale + Telegram inbound « photo de toi » (`false` pour off) | on |
| `CODEBUDDY_LISA_LORA_TRIGGER` | Trigger LoRA Lisa si pas de `.codebuddy/lora/lisa/project.json` | `ohwx lisa` |
| `CODEBUDDY_COMFYUI_LORA` | LoRA Comfy : `lisa`, `lisa.safetensors`, `auto` (scan models/loras), `none` | unset ; selfie → `auto` |
| `CODEBUDDY_COMFYUI_LORA_STRENGTH` | Intensité LoRA modèle+CLIP | `0.85` |
| `CODEBUDDY_LISA_SELFIE_COOLDOWN_MS` | Cooldown entre selfies (ms) | `45000` |
| `CODEBUDDY_SENSORY_ALERT_TOKEN` / `_CHAT` | Bot Telegram pour alertes, notes vocales **et selfies** Lisa | unset |

#### Fournisseur d'images `chatgpt` (backend Codex / gpt-image-2)

Code Buddy supporte la génération et l'édition d'images à 0 $ via l'abonnement ChatGPT / Codex :
- **Activation** : `CODEBUDDY_IMAGE_PROVIDER=chatgpt` ou auto-sélectionné quand aucune clé `OPENAI_API_KEY` / `XAI_API_KEY` n'est définie et qu'une session ChatGPT active existe (`~/.codebuddy/codex-auth.json` ou `~/.codex/auth.json`).
- **Connexion** : `buddy login` ou `/login chatgpt`. Si le jeton expire, un rafraîchissement OAuth automatique est tenté sur 401.
- **Backend & Modèle** : Endpoint `/responses` du backend Codex avec outil `image_generation`, modèle effectif `gpt-image-2`.
- **Édition** : Supportée via `editImage` avec préservation de contexte par `input_image` (sans masque alpha direct ; délimitation par indications de régions normalisées).
- **Sortie** : Fichiers PNG sauvés dans `.codebuddy/media-generation/images/` avec sidecar `.meta.json` (`provider: 'chatgpt'`, `model: 'gpt-image-2.5-flare'`).

Doc LoRA : [krea-lora.md](./krea-lora.md).

### Channels

| Variable | Description |
|:---------|:------------|
| `TELEGRAM_BOT_TOKEN` | Telegram bot token |
| `TELEGRAM_API_BASE` | Telegram Bot API origin (default `https://api.telegram.org`). Point at a local fake for tests; trailing slashes are stripped |
| `DISCORD_TOKEN` | Discord bot token |
| `SLACK_BOT_TOKEN` | Slack bot token |
| `FEISHU_APP_ID` / `FEISHU_APP_SECRET` | Feishu/Lark app credentials |
| `CODEBUDDY_CONVERSATION_BRIDGE` | Share one companion thread between resident voice and a configured channel |
| `CODEBUDDY_CONVERSATION_CHANNEL` / `_CHANNEL_ID` | Target transport and chat/room ID for voice ↔ channel continuity |
| `CODEBUDDY_CONVERSATION_CHANNEL_THREAD` | Optional topic/thread inside the configured channel |
| `CODEBUDDY_CONVERSATION_THREAD_ID` | Stable logical companion thread name (default: robot name) |
| `CODEBUDDY_CONVERSATION_MIRROR_VOICE` | Publish recognized voice and companion speech to the target channel |
| `CODEBUDDY_CONVERSATION_COWORK` | Let explicitly linked Cowork sessions join the companion thread (default: true) |
| `CODEBUDDY_CONVERSATION_MIRROR_COWORK` | Publish linked Cowork turns to the configured channel (default: true) |
| `CODEBUDDY_CONVERSATION_COWORK_HISTORY` | Recent shared turns imported by a linked Cowork session, clamped to 4-80 (default: 24) |
| `CODEBUDDY_CONVERSATION_PERSIST` | Persist the bounded shared thread in a private local JSONL journal |
| `CODEBUDDY_CONVERSATION_MAX_HISTORY_BYTES` | Compact the private journal at this byte bound (32 KiB-64 MiB; default scales with the event cap) |
| `CODEBUDDY_EPISODE_JOURNAL` / `_EVERY` | Consolidate the complete thread into a deduplicated where-we-were memory (opt-in, default every 40 beats) |
| `CODEBUDDY_CONVERSATION_EVAL` | Evaluate complete user/Lisa exchanges locally and learn only from recurring weaknesses (default: true) |
| `CODEBUDDY_CONVERSATION_EVAL_EVERY` | Heartbeat interval for aggregate conversation evaluation (default: 30) |
| `CODEBUDDY_CONVERSATION_EVAL_MIN_STREAK` | Consecutive detections required before a reversible guidance change (default: 2) |
| `CODEBUDDY_CONVERSATION_EVAL_COOLDOWN_MS` | Minimum delay between learned guidance changes (default: 21600000 / 6 h) |
| `CODEBUDDY_AVATAR_BRIDGE` | Publish scoped `avatar:event` performance cues for Unreal/MetaHuman (default: true) |
| `CODEBUDDY_AVATAR_STREAM_AUDIO` | `auto` streams bounded WAV only while a compatible renderer is alive; `true`/`false` force the behavior (default: `auto`) |

### Voice Rendering

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CODEBUDDY_TTS_ENGINE` | Renderer selection: `pocket`, `voicebox`, or `piper` | `pocket` |
| `CODEBUDDY_POCKET_VOICE` / `_LANG` | Realtime Pocket voice and language | `estelle` / `french` |
| `CODEBUDDY_POCKET_URL` / `_SERVER` | Resident Pocket endpoint and auto-start toggle | `http://127.0.0.1:8766` / `true` |
| `CODEBUDDY_VOICEBOX_URL` | Trusted Voicebox REST endpoint; prefer Tailscale for GPU node | `http://127.0.0.1:17493` |
| `CODEBUDDY_VOICEBOX_PROFILE` | Required Voicebox profile name or id | unset |
| `CODEBUDDY_VOICEBOX_ENGINE` | Voicebox backend (`qwen`, `qwen_custom_voice`, `luxtts`, `chatterbox`, `chatterbox_turbo`, `tada`, `kokoro`) | `qwen` |
| `CODEBUDDY_VOICEBOX_LANGUAGE` / `_MODEL_SIZE` | Voicebox language and model size | `fr` / `1.7B` |
| `CODEBUDDY_VOICEBOX_INSTRUCT` | Acoustic delivery only (tone/pace; never rewrites words). Default Lisa warmth FR | Lisa preset in `assistant-config` |
| `CODEBUDDY_VOICEBOX_AUDIO_STREAM` | Pipe returned WAV directly to speakers/avatar | `true` |
| `CODEBUDDY_TTS_VOLUME` | Assistant-only normalized output volume (0–100) | `100` |
| `COWORK_DICTATION_SHORTCUT` | Cowork global dictation accelerator; press once to record and again to transcribe/paste | `CommandOrControl+Shift+Space` |

Code Buddy always sends `personality: false` to Voicebox: the renderer cannot rewrite Lisa's
answer. Voicebox falls back to Pocket and then Piper. Diagnose without changing configuration with
`buddy assistant voicebox`; create an authorized profile with
`buddy assistant voicebox-clone <name> <audio> --text <transcript> --consent`, or remove one with
`buddy assistant voicebox-delete <profile-id> --yes`. A non-cloned local preset can be created with
`buddy assistant voicebox-preset <name> --engine kokoro --voice ff_siwis`; `voicebox-model` administers downloads and VRAM. Add `--benchmark` to compare the cold/warm
Voicebox and Pocket latency.
Use `buddy assistant latency --engine both` to measure the real prefetched-answer path to first PCM
without opening speakers or publishing to Telegram/MetaHuman.
For a remote desktop install, Voicebox is loopback-only by default. Prefer a private Tailscale TCP
forwarder (`tailscale serve --bg --tcp=17493 tcp://127.0.0.1:17493`) over binding the unauthenticated
API to a public interface.

### Explicit One-Shot Vision

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CODEBUDDY_VISION_MODEL` | Multimodal model used only after an explicit spoken look/see request | unset (vision answers fail honestly) |
| `CODEBUDDY_VISION_BASE_URL` | OpenAI-compatible visual endpoint; remote endpoints require HTTPS unless explicitly allowed below | `http://127.0.0.1:11434/v1` |
| `CODEBUDDY_VISION_API_KEY` | Dedicated key for a custom/authenticated visual endpoint; ambient OpenAI credentials are never sent to custom hosts | unset |
| `CODEBUDDY_VISION_ALLOW_INSECURE_REMOTE` | Permit remote plaintext HTTP only on a trusted private transport such as an explicitly accepted Tailscale path | `false` |
| `CODEBUDDY_VISION_TIMEOUT_MS` | Deadline for the multimodal analysis request (clamped to 10–120000 ms) | `30000` |
| `CODEBUDDY_VISION_CAMERA_DEVICE` | Explicit ffmpeg camera device; otherwise uses `BUDDY_SENSE_CAMERA_INDEX` on Linux/macOS | platform default |

The voice path captures one temporary frame only after an explicit visual request. The frame is
private (`0600` inside a `0700` directory), omitted from conversation/percept journals, deleted as
soon as it is loaded and retried in a `finally` block, and never sent through provider fallback.
A redacted audit event records camera use without image, path, device command, or utterance. Only
bounded textual evidence continues; `localDeletionVerified` describes local cleanup only, never a
remote endpoint's retention policy.

### Runtime

| Variable | Description | Default |
|:---------|:------------|:--------|
| `GROK_BASE_URL` | Custom API endpoint | - |
| `GROK_MODEL` | Default model | - |
| `CODEBUDDY_MAX_TOKENS` | Override response token limit | model's maxOutputTokens |
| `CODEBUDDY_NATIVE_SANDBOX` | Opt-in kernel confinement for `bash` (`true`, `bwrap`, `landlock`, `seatbelt`). Fail-closed if unavailable. | unset (off) |
| `CODEBUDDY_BATCH_CONCURRENCY` | Maximum concurrent `/batch` delegate threads | `1` |
| `CODEBUDDY_BATCH_MAX_ROUNDS` | Maximum tool execution rounds per `/batch` delegate | `6` |
| `MAX_COST` | Session cost limit ($) | $10 (YOLO: $100) |
| `YOLO_MODE` | Full autonomy mode | false |
| `JWT_SECRET` | API server auth | Required in production |
| `CODEBUDDY_AUTOCOMPACT_PCT` | Auto-compact threshold (% of context window) | - |
| `CODEBUDDY_RTK` | Enable RTK shell command rewriting | false |
| `CODEBUDDY_RTK_REWRITE` | Alias flag for RTK shell command rewriting | false |
| `CODEBUDDY_RTK_TIMEOUT_MS` | Timeout for `rtk rewrite` before fallback | 1000 |
| `CODEBUDDY_LM_RESIZER` | Enable recoverable post-execution compression of large tool outputs | false (Cowork: auto) |
| `CODEBUDDY_LM_RESIZER_MAX_INPUT_BYTES` | Memory ceiling (UTF-16 units, despite the name) for a tool output handed whole to lm-resizer (the provider cap of ~100 KB is only applied afterwards, as a fallback and to the display copy); ignored when `CODEBUDDY_LM_RESIZER` is off | `16777216` |
| `CODEBUDDY_LM_RESIZER_BIN` | Override path to the `lm-resizer` binary | local release build, then PATH |
| `CODEBUDDY_LM_RESIZER_STORE` | Override the CCR SQLite store used by Code Buddy | `~/.codebuddy/lm-resizer.db` |
| `CODEBUDDY_LM_RESIZER_URL` / `LM_RESIZER_URL` | HTTP sidecar URL (preferred low-latency transport; CLI is the fallback) | `http://127.0.0.1:8787` |
| *(contrat CLI, 04/10/2026)* | Le repli CLI exige `lm-resizer` >= 0.2.4 : `tool-output --command <cmd> --exit-code <n> --json --store <db>` avec le texte sur stdin (la forme `--request-json` des anciennes branches est reconnue si l'aide l'annonce). La forme est détectée une fois par processus (`tool-output --help`). Un échec est journalisé en `warn` une seule fois, puis la sortie reste brute. `buddy doctor --integrations` signale un binaire incompatible. Le sidecar HTTP de 0.2.4 n'annonce pas `tool-output-v1` : le CLI sert alors de transport. Une commande de lecture (`cat`, `view_file`) reste littérale par conception ; la compression porte sur les sorties de journaux, de builds, de tests. | — |
| `CODEBUDDY_LM_RESIZER_TOKEN_FILE` | Private sidecar-token file; rejected when group/world-readable on Unix | `~/.codebuddy/lm-resizer/server-token` |
| `CODEBUDDY_LM_RESIZER_SERVER_TOKEN` / `CODEBUDDY_LM_RESIZER_TOKEN` | Direct sidecar-token override (sensitive; prefer the token file) | unset |
| `CODEBUDDY_FALLBACK_PROVIDERS` | Comma-separated provider/model fallbacks, for example `openai:gpt-4o,glm:glm-5-code` | unset |
| `CODEBUDDY_FALLBACK_PROVIDER` / `CODEBUDDY_FALLBACK_MODEL` | Single provider/model fallback pair | unset |
| `CODEBUDDY_VOICE_RESPONSE_STYLE` | Adaptive spoken response depth: `natural`, `concise`, or `developed` | natural |
| `CODEBUDDY_PREFETCH` | Preload structured news, market, agenda, date, and configured weather evidence | true |
| `CODEBUDDY_PREFETCH_INTERVAL_MS` | Wall-clock fresh-context refresh interval | 900000 |
| `CODEBUDDY_MARKET_SYMBOLS` | Additional comma-separated market watchlist; deduplicated and capped at 10 total symbols after `^FCHI,^GSPC,^IXIC` | unset |
| `CODEBUDDY_CHANNEL_TURN_TIMEOUT_MS` | Watchdog for a serialized channel turn; releases Telegram/Discord/Slack FIFO after bounded cleanup (1000–900000 ms) | 180000 |
| `CODEBUDDY_SEMANTIC_GATE` | Semantic audit + at most one independently re-audited revision for developed/deliberative companion answers (`auto`, `true`, `false`) | auto |
| `CODEBUDDY_NEWS_QUERY` | Preferred news topics; the default is balanced into general and technology lanes | France/world/technology/AI |
| `CODEBUDDY_NEWS_LOCALE` | Search language and country used for the grounded bulletin | fr-FR |
| `CODEBUDDY_NEWS_SEARCH_PACE_MS` | Delay between free-provider news lanes to respect request-rate limits | 1100 |
| `OPENROUTER_PROVIDER_*` | OpenRouter provider routing options | unset |
| `CODEBUDDY_AUXILIARY_<TASK>_*` | Hermes-style auxiliary provider/model/base URL/API key/timeout overrides | unset |
| `AUXILIARY_VISION_MODEL` | Hermes-compatible vision model override | unset |
| `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY` | HTTP proxy support | - |

### Persistent Memory

Code Buddy's markdown memory is bounded like Hermes: project memory defaults to
2,200 chars and user/profile memory defaults to 1,375 chars. Writes that would
overflow return an error so the agent can consolidate or remove entries before
retrying.

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CODEBUDDY_MEMORY_ENFORCE_LIMITS` | Reject writes over the char budget | true |
| `CODEBUDDY_MEMORY_PROJECT_CHAR_LIMIT` | Project memory budget | 2200 |
| `CODEBUDDY_MEMORY_USER_CHAR_LIMIT` | User/profile memory budget | 1375 |
| `CODEBUDDY_MEMORY_SECURITY_SCAN` | Block prompt-injection, credential-exfiltration, private-key, and invisible-Unicode memory writes | true |
| `CODEBUDDY_MEMORY_REJECT_DUPLICATES` | Treat exact duplicate memory writes as successful no-ops | true |
| `CODEBUDDY_MEMORY_AUTO_PROPOSE` | Enqueue review-gated long-term memory candidates at session end | true |

Session-end auto-memory never writes accepted memory directly. It stores
pending candidates in `.codebuddy/memory-candidates.json`; approve them with
`/memory accept <id>` after review.

### Debugging

| Variable | Description | Default |
|:---------|:------------|:--------|
| `CACHE_TRACE` | Debug prompt construction | false |
| `PERF_TIMING` | Startup phase profiling | false |
| `VERBOSE` | Verbose output | false |
| `SENTRY_DSN` | Sentry error reporting. Ignored until `/telemetry on`. | - |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OpenTelemetry OTLP endpoint. Ignored until `/telemetry on`. | - |
| `DO_NOT_TRACK` | `1` disables telemetry even if the saved setting is on. | unset |
| `LOG_MAX_SIZE` | Max log file size | 10MB |
| `LOG_MAX_FILES` | Max rotated log files | 5 |

## TOML Config

Main config file: `.codebuddy/config.toml`

```toml
[model_pairs]
architect = "claude-sonnet-4"
editor = "grok-code-fast-1"

[agent_defaults]
imageGenerationModel = "dall-e-3"

[agent_defaults.agents.sql]
temperature = 0.2
maxTokens = 4096

[integrations]
# Legacy pre-execution command rewriting; explicit opt-in only.
rtk_enabled = false

# Messaging sessions (Telegram, webchat, and the other channel adapters).
# mode none is the default and keeps the current transcript.
# both resets on the first of idle_minutes or the local at_hour boundary.
# Each store the reset clears (agent cache, disk session, companion file,
# in-memory companion map) is archived and read back on its own.
# A later reset writes a new epoch file and does not replace the previous one.
# A failed read is not an empty archive: the reset is cancelled.
# A failed archive, or a failed companion-history wipe, cancels the clear.
# CODEBUDDY_SESSION_RESET_ARCHIVE_DIR relocates the archive directory.
# It must be absolute; a symlink or a non-directory at that path is refused.
# A config file that is present but unreadable or unparseable cancels the reset.
# So does a session_reset the files no longer describe since the config was
# loaded (another current directory, an edit): restart to apply the new one.
# The policy is read again right before the archive and before each erase;
# an edit made while the reset runs stops it at that step.
# The disk session is archived as a byte-for-byte copy of its file, read once
# under the session lock: an encrypted file gives an encrypted copy. When the
# session store would encrypt the session (encrypted flag, encrypted messages,
# or SESSION_ENCRYPTION=true), the other stores are sealed with the same key
# and reopened before anything is cleared; none is kept in clear. A session
# still in clear on disk while encryption is required is neither archived nor
# cleared until its next save encrypts it. The clear only runs if the file
# still holds the archived bytes and the same encryption rule applies.
[session_reset]
mode = "none"
idle_minutes = 1440
at_hour = 4

[profiles.fast]
model = "grok-code-fast-1"
temperature = 0.3

[tool_loop_guardrails]
warnings_enabled = true
hard_stop_enabled = true

[tool_loop_guardrails.warn_after]
# Defaults: identical failed arguments warn at 2 and stop at 3 (one retry,
# then one chance to react). Explicit 0 turns either failure threshold off. It does not turn the
# historical guard off: idempotent_no_progress of 0 keeps the default (warn at
# 5, stop at 8) and cannot go below 2. same_tool_failure counts every failure
# of that tool during the turn, even when the arguments change — keep it high
# if a search is allowed to retry. exact_failure can also stop a legitimate
# retry of the same arguments after a changing external error.
# A successful edit or shell write restarts exact_failure for a failing command.
exact_failure = 2
same_tool_failure = 0
idempotent_no_progress = 5

[tool_loop_guardrails.hard_stop_after]
exact_failure = 3
same_tool_failure = 0
idempotent_no_progress = 8

# warnings_enabled and hard_stop_enabled default to true. Setting both to
# false disables warn and stop. That is an operator choice. repeatSafe tools
# (process, gpu_media_job) are never counted. A result that changes does not
# trip the historical identical-result mode. The section is read from the
# profile config.toml, not from a named [profiles.<name>] overlay.
# A fifo, directory, or other non-regular config.toml is not read: the guard
# keeps its default thresholds and the security audit fails that path.
# The read is capped at 512 KiB. A symlink is followed only when its target
# is a regular file inside that cap.

[[security.audit.suppressions]]
checkId = "skills.firewall.review"
reason = "reviewed before this profile was shared"
```

### Cache and context

The compatible OpenAI prompt keeps application instructions before runtime
context, memory and intro hooks. Daily prompt variation is disabled by default.
`CODEBUDDY_OPENAI_STABLE_CONTEXT=true` additionally preserves successive system
snapshots after the existing turns, including when resuming an old session.
This mode is opt-in: current compactors pin system snapshots, so long sessions
can exhaust their context budget. The default replaces the current system
snapshot while preserving user, assistant and tool turns. Native Anthropic
chronology is unchanged.

MCP schemas are deferred above **10 tools**, with selected schemas hydrated by
RAG or `tool_search`. Set `CODEBUDDY_MCP_DEFER_THRESHOLD=30` to retain the previous
threshold (`0` defers every nonempty MCP catalog). `/mcp` shows the connected
servers' full schema token estimates before selection; `buddy mcp audit` gives
the detailed existing report. These estimates use characters/4, not provider
billing token counts.

`CODEBUDDY_CONTEXT_ZOOM=true` stays opt-in. It makes compacted tool outputs
recoverable with `context_expand`; the existing compactor provides the token
reduction. See [Context zoom](cb2/context-zoom.md).

### Folders you have not approved

A cloned repository chooses the content of its `.env` and of the settings files of
its `.codebuddy/`. Until you run `buddy trust` in the folder:

- `.env` is not read, not even for a key: it would replace yours, or move the
  session to another account;
- `settings.json`, `settings.local.json` and `config.toml` only choose the display
  (`theme`, `[ui]`). Models, addresses, profiles, limits, goals and instruction
  files are ignored;
- `channels.json`, `ssh-hosts.json`, `mcp.json`, `mcp-servers.json`, `hooks.json`,
  `autonomy.json`, `security.json`, `approval-mode.json`, `permissions.json`, the
  tools the agent wrote there, `extensions/`, `plugins/` and the WhatsApp session
  are ignored. Your own files in `~/.codebuddy` are used instead.

A file you name yourself (`--config`, `CODEBUDDY_CHANNEL_CONFIG`) is your choice and
is read.

One line per file says so. A model you choose in such a folder is saved in your own
settings.

The decision is made before the first request, in a terminal as with `-p`.

### Config Profiles

Named profiles are deep-merged with base config. Use via `buddy --profile <name>`.

A profile may name an address. A key found on the machine is only used with its
own service, so the key of a profile comes from, in this order: `-k`, the
`provider` written next to `baseURL` (its environment key), or the environment key
of the service that has this address. A local or private server needs none.
Otherwise Code Buddy stops before any request.

```toml
[profiles.gateway]
provider = "openai"
baseURL = "https://models.example/v1"
model = "example-model"
```

### Config Mutator

Set values at runtime:

```bash
/config set model_pairs.architect "claude-sonnet-4"
/config set agent_defaults.imageGenerationModel "dall-e-3"
```

Supports dot-notation, SecretRef resolution, dry-run mode, and batch JSON.

## Project Settings

`.codebuddy/settings.json`:

```json
{
  "systemPrompt": "You are working on a TypeScript project.",
  "tools": {
    "enabled": ["read_file", "search", "bash"],
    "disabled": ["web_search"]
  },
  "security": {
    "mode": "auto-edit",
    "bashAllowlist": ["npm *", "git *"]
  },
  "codebuddyMdExcludes": ["packages/legacy/**"],
  "channels": {
    "telegram": {
      "type": "telegram",
      "token": "...",
      "adminUsers": ["user_id"]
    }
  }
}
```

## Model-Aware Limits

`src/config/model-tools.ts` defines per-model capabilities with glob matching (e.g., `grok-3*`, `claude-*`):

- `contextWindow` -- total context window size
- `maxOutputTokens` -- maximum response tokens
- `patchFormat` -- preferred patch format for the model

Used by `client.ts` for response size and `context-manager-v2.ts` for context budget.

## Advanced Config (Effort Levels)

`src/config/advanced-config.ts` defines effort levels:

| Level | Temperature | Token Budget |
|:------|:------------|:-------------|
| `low` | Lower | Reduced |
| `medium` | Default | Standard |
| `high` | Higher | Increased |

## Identity Files

Identity system for customizing agent personality:
- `SOUL.md` -- agent personality and behavior
- `USER.md` -- user information and preferences
- `AGENTS.md` -- agent-specific instructions

Located in project root or `.codebuddy/`. Hot-reload supported.

```bash
buddy identity show          # List loaded identity files
buddy identity get <name>    # Show specific file
buddy identity set <name>    # Edit identity file
buddy identity prompt        # Show combined identity prompt
```

## Personas

Hot-reloadable personality presets:

```
/persona list                # List available personas
/persona use <name>          # Switch persona
/persona info <name>         # Show persona details
/persona reset               # Reset to default
```

## i18n

6 locales supported: English (complete), French (complete), German, Spanish, Japanese, Chinese (stubs). Use the `t()` function from `src/i18n/index.ts`.
