# AI Providers

Code Buddy resolves providers through a shared runtime catalog in
`src/providers/provider-catalog.ts`. The catalog mirrors the Hermes-style
runtime split: provider id, API mode, base URL, credential source, and default
model are resolved before the agent loop builds a client.

The main `CodeBuddyClient` path directly supports ChatGPT OAuth,
OpenAI-compatible endpoints, and Gemini native. Azure OpenAI, AWS Bedrock, and
GitHub Copilot remain plugin-native providers because they need non-standard
auth headers or request transports.

## Provider Table

| Provider | Runtime path | Env / credential | Models (examples) |
|:---------|:-------------|:-----------------|:------------------|
| **ChatGPT OAuth** | direct Responses Lite | `buddy login chatgpt` | gpt-6-sol (CLI catalog default), gpt-5.6-terra, gpt-5.6-luna |
| **Ollama** | direct OpenAI-compatible | `OLLAMA_HOST` | qwen2.5-coder, llama3, devstral |
| **LM Studio** | direct OpenAI-compatible | `LMSTUDIO_HOST` / `LM_STUDIO_HOST` | Any local served model |
| **Grok** (xAI) | direct OpenAI-compatible | `GROK_API_KEY` / `XAI_API_KEY` | grok-4, grok-code-fast-1 |
| **Gemini** (Google) | direct Gemini native | `GOOGLE_API_KEY` / `GEMINI_API_KEY` | gemini-2.5-flash, gemini-2.5-pro |
| **OpenAI** | direct OpenAI-compatible | `OPENAI_API_KEY` | gpt-4o, o-series |
| **Claude** (Anthropic) | direct OpenAI-compatible | `ANTHROPIC_API_KEY` | claude-sonnet-4, opus |
| **Mistral** | direct OpenAI-compatible | `MISTRAL_API_KEY` | mistral-large, codestral |
| **Groq** | direct OpenAI-compatible | `GROQ_API_KEY` | Llama, Mixtral |
| **Together AI** | direct OpenAI-compatible | `TOGETHER_API_KEY` | Open models |
| **Fireworks AI** | direct OpenAI-compatible | `FIREWORKS_API_KEY` | Open models |
| **OpenRouter** | direct OpenAI-compatible | `OPENROUTER_API_KEY` | 100+ routed models |
| **NovitaAI** | direct OpenAI-compatible | `NOVITA_API_KEY` | Kimi, DeepSeek, Qwen |
| **z.ai / GLM** | direct OpenAI-compatible | `GLM_API_KEY` / `ZAI_API_KEY` | glm-5, glm-5-code |
| **Kimi / Moonshot** | direct OpenAI-compatible | `KIMI_API_KEY` / `MOONSHOT_API_KEY` | kimi-k2.5, kimi-latest |
| **Kimi / Moonshot China** | direct OpenAI-compatible | `KIMI_CN_API_KEY` | kimi-k2.5, moonshot-v1 |
| **Arcee AI** | direct OpenAI-compatible | `ARCEEAI_API_KEY` | Trinity, AFM |
| **GMI Cloud** | direct OpenAI-compatible | `GMI_API_KEY` | DeepSeek, GLM, Gemini-routed models |
| **MiniMax** | direct OpenAI-compatible | `MINIMAX_API_KEY` | MiniMax-M2.x |
| **MiniMax China** | direct OpenAI-compatible | `MINIMAX_CN_API_KEY` | MiniMax-M2.x |
| **Alibaba / DashScope** | direct OpenAI-compatible | `DASHSCOPE_API_KEY` | Qwen |
| **Alibaba Coding Plan** | direct OpenAI-compatible | `ALIBABA_CODING_PLAN_API_KEY` | Qwen Coder |
| **Kilo Code Gateway** | direct OpenAI-compatible | `KILOCODE_API_KEY` | Gateway-routed models |
| **Xiaomi MiMo** | direct OpenAI-compatible | `XIAOMI_API_KEY` | MiMo |
| **Tencent TokenHub** | direct OpenAI-compatible | `TOKENHUB_API_KEY` | TokenHub-routed models |
| **OpenCode Zen / Go** | direct OpenAI-compatible | `OPENCODE_ZEN_API_KEY` / `OPENCODE_GO_API_KEY` | OpenCode-routed models |
| **DeepSeek** | direct OpenAI-compatible | `DEEPSEEK_API_KEY` | deepseek-chat, deepseek-reasoner |
| **Hugging Face** | direct OpenAI-compatible | `HF_TOKEN` / `HUGGINGFACE_API_KEY` | Router-served open models |
| **NVIDIA NIM** | direct OpenAI-compatible | `NVIDIA_API_KEY` | Nemotron, NIM catalog |
| **Ollama Cloud** | direct OpenAI-compatible | `OLLAMA_API_KEY` | Cloud-served Ollama models |
| **StepFun** | direct OpenAI-compatible | `STEPFUN_API_KEY` | Step models |
| **vLLM** | direct OpenAI-compatible | `VLLM_BASE_URL` | Self-hosted models |
| **Custom** | direct OpenAI-compatible | `CODEBUDDY_BASE_URL` + `CODEBUDDY_API_KEY` | Any compatible model |
| **Azure OpenAI** | plugin-native | `AZURE_OPENAI_ENDPOINT` | Azure deployments |
| **AWS Bedrock** | plugin-native | `AWS_BEDROCK_REGION` | Bedrock models |
| **GitHub Copilot** | plugin-native | `GITHUB_COPILOT_TOKEN` | Copilot models |
| **Antigravity CLI** | subscription subprocess | `AGY_CLI_PATH` | Dynamically discovered with `agy models` |
| **Lemonade** | local OpenAI-compatible | `LEMONADE_HOST` | Downloaded Ryzen NPU/GPU/CPU models |

Legacy/non-chat helper providers such as Deepgram remain in `src/providers/additional-providers.ts`.

## Subscription and free-capacity providers

Code Buddy keeps subscription authentication separate from metered API keys:

- `buddy login xai` stores and refreshes the Grok/xAI subscription OAuth token;
- ChatGPT OAuth discovers the account's live Codex model catalog and uses
  a CLI catalog default of `gpt-6-sol`; Fleet defaults to `gpt-5.5` and Cowork to `gpt-5.6-sol`. The catalog is cached with its ETag, so newly
  available models do not require another hard-coded registry update;
- ChatGPT OAuth and Gemini CLI use their existing subscription transports;
- Antigravity is opt-in with `CODEBUDDY_PEER_PROVIDER=agy-cli`. The provider
  always launches `agy` with `--mode plan --sandbox`; Code Buddy remains the
  sole tool executor. Its model names are discovered dynamically through a
  pseudo-terminal because `agy models` requires a TTY;
- OpenRouter defaults to `openrouter/free` and advertises the curated `:free`
  pool from the runtime provider catalog. It remains cloud egress even when the
  selected model costs zero;
- The local Lemonade catalog defaults to `http://127.0.0.1:13305/api/v1/models`.
  Use `LEMONADE_HOST` to specify another API base URL.

Examples:

```bash
# Google Antigravity subscription, read-only advisor
AGY_CLI_PATH="$HOME/.local/bin/agy" \
CODEBUDDY_PEER_PROVIDER=agy-cli \
CODEBUDDY_PEER_MODEL='Gemini 3.1 Pro (High)' buddy server

# Local Lemonade Server
CODEBUDDY_PEER_PROVIDER=lemonade \
LEMONADE_HOST=http://127.0.0.1:13305 \
LEMONADE_MODEL=Qwen3.6-35B-A3B-MTP-GGUF buddy server

# OpenRouter zero-cost router
CODEBUDDY_PEER_PROVIDER=openrouter \
OPENROUTER_MODEL=openrouter/free buddy server
```

## Plugin-Native Transports

Azure OpenAI, AWS Bedrock, and GitHub Copilot are present in the same runtime
catalog as direct providers, but `resolveProviderFromCatalog()` intentionally
does not return them for the main OpenAI-compatible `CodeBuddyClient` path.
Use `resolvePluginRuntimeProvider()` when a feature needs to inspect readiness
for these bundled transports:

| Provider | Plugin | Configured when |
|:---------|:-------|:----------------|
| Azure OpenAI | `bundled-azure-openai` | `AZURE_OPENAI_ENDPOINT` plus `AZURE_OPENAI_API_KEY` or `AZURE_OPENAI_AD_TOKEN` |
| AWS Bedrock | `bundled-bedrock` | `AWS_BEDROCK_REGION` or `AWS_REGION`, plus `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` |
| GitHub Copilot | `bundled-copilot` | `GITHUB_COPILOT_TOKEN`, `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, or `GITHUB_TOKEN` |

The CLI shows these in a separate `Plugin-native providers` section under
`buddy provider list`. `buddy provider set` remains limited to direct providers
until the active chat runtime can dispatch through these plugin transports.

## Runtime Detection

`detectProviderFromEnv()` now uses the runtime catalog. Detection order is:

1. `CODEBUDDY_PROVIDER` override, including aliases such as `claude`, `xai`,
   `google`, `lm-studio`, `glm`, `kimi`, `dashscope`, and `hf`.
2. ChatGPT OAuth credentials from `~/.codebuddy/codex-auth.json`.
3. Local providers configured by host URL: Ollama, LM Studio, then vLLM.
4. Cloud API-key providers in catalog priority order, including Hermes-style
   OpenAI-compatible provider IDs such as `novita`, `zai`, `kimi-coding`,
   `minimax`, `alibaba`, `deepseek`, `huggingface`, and `nvidia`.

For local providers the catalog normalizes host-only values to OpenAI-compatible
`/v1` base URLs. For example, `OLLAMA_HOST=localhost:11434` resolves to
`http://localhost:11434/v1`.

## Local Models (Ollama) — Agentic Loop Checklist

Three things decide whether a free local model can actually *drive the
agent* (edit files, call tools) instead of just chatting. All three were
tested together:

1. **Force the provider.** Auto-detection prefers an active ChatGPT
   login over `OLLAMA_HOST` — set `CODEBUDDY_PROVIDER=ollama`
   explicitly:

   ```bash
   CODEBUDDY_PROVIDER=ollama OLLAMA_HOST=http://localhost:11434 \
     OLLAMA_MODEL=qwen3.5:35b buddy -p "..." --output-format json
   ```

2. **Pick a tool-capable family.** `src/config/model-tools.ts`
   deliberately gates `gemma*`, `llama3*`, `deepseek*` and `qwen2.5*` to
   **chat-only** (`supportsToolCalls: false` — they hallucinate tool
   JSON as text). **`qwen3*` is the supported local agentic family**: it
   reliably emits structured OpenAI tool calls through Ollama.

3. **Raise Ollama's context window.** Ollama's default `num_ctx` (4096)
   is silently fatal for agentic use: the system prompt + tools
   (~6k tokens) overflow it, generation is truncated at 0 tokens
   (`finish_reason: "length"`) and the agent degrades to a placeholder
   answer. Either start the service with `OLLAMA_CONTEXT_LENGTH=16384`
   (or higher), or derive a model with a bigger window:

   ```bash
   printf 'FROM qwen3.5:35b\nPARAMETER num_ctx 32768\n' > Modelfile
   ollama create qwen3.5-ctx32k -f Modelfile
   OLLAMA_MODEL=qwen3.5-ctx32k ...
   ```

## Connection Profiles

Configure profiles in `~/.codebuddy/user-settings.json`:

```json
{
  "connection": {
    "activeProfileId": "grok",
    "profiles": [
      {
        "id": "grok",
        "name": "Grok API (xAI)",
        "provider": "grok",
        "baseURL": "https://api.x.ai/v1",
        "model": "grok-4-latest"
      },
      {
        "id": "lmstudio",
        "name": "LM Studio Local",
        "provider": "lmstudio",
        "baseURL": "http://localhost:1234/v1",
        "apiKey": "lm-studio"
      }
    ]
  }
}
```

Switch profiles at runtime:

```bash
buddy --model grok-code-fast-1
/profile lmstudio            # Switch in-session
/switch gemini-2.5-flash     # Mid-conversation model switch
/switch auto                 # Revert to default
```

## Model Pairs (Architect/Editor)

Split planning and editing across models via TOML config:

```toml
[model_pairs]
architect = "claude-sonnet-4"
editor = "grok-code-fast-1"
```

Planning tasks route to `architect`, code editing routes to `editor`.

## Circuit Breaker and Failover

Each provider has a 3-state circuit breaker (CLOSED/OPEN/HALF_OPEN):
- **Failure threshold:** 5 consecutive failures opens the circuit
- **Reset timeout:** 30 seconds before trying again
- Opt-in via `circuitBreaker: true` in ChatOptions

The model failover chain cascades across providers with health tracking and cooldown periods.

## Hermes-Style Fallback Providers

Code Buddy can try cross-provider fallbacks when the primary `chat()` call
throws, similar to Hermes' `fallback_providers` list. The fallback is scoped to
the failed turn: the next user message starts again with the primary provider.

Configure one or more fallbacks with provider IDs or aliases from the runtime
catalog:

```bash
CODEBUDDY_FALLBACK_PROVIDERS=openai:gpt-4o,openrouter:anthropic/claude-sonnet-4
OPENAI_API_KEY=...
OPENROUTER_API_KEY=...
```

For a single fallback, these are equivalent:

```bash
CODEBUDDY_FALLBACK_PROVIDER=kimi
CODEBUDDY_FALLBACK_MODEL=kimi-k2-thinking
KIMI_API_KEY=...
```

Each fallback is resolved through `src/providers/provider-catalog.ts`, so aliases
like `glm`, `kimi`, `dashscope`, and `hf` work the same way as `buddy provider`.
Unconfigured API-key providers are skipped. Requests can disable fallback for a
specific call with `ChatOptions.disableProviderFallback = true`.

If auth profiles are registered for the active provider, Code Buddy tries those
same-provider credential-pool candidates first. A failed auth profile is marked
with the existing cooldown/backoff logic before Code Buddy moves on to the next
credential or to the cross-provider fallback list.

## Automatic provider failover (quota / overload / outage)

Opt-in, default **off** (`CODEBUDDY_PROVIDER_FALLBACK` unset or `false` leaves
the Hermes list above unchanged).

When `CODEBUDDY_PROVIDER_FALLBACK=true`, every `CodeBuddyClient.chat` /
`chatStream` call (channels, companion, headless `-p`) classifies the failure:

| Kind | Signals | Action |
|---|---|---|
| `quota_exhausted` | 429 `usage_limit_reached`, `insufficient_quota`, billing | Bench until `resets_in_seconds` (default 1 h), switch |
| `overloaded` | 503, 529, `overloaded_error` | Bench 60 s (exponential backoff), switch |
| `unreachable` | `ECONNREFUSED`, timeout | Bench 5 min, switch |
| `auth` | 401 / 403 | **No silent switch** — log and surface the error |
| `other` | 400, unknown | Original error unchanged |

Chain: `CODEBUDDY_FALLBACK_CHAIN="chatgpt-oauth>xai>gemini>ollama:qwen3.8-ctx32k:latest"`.
Unset → current provider, then every authenticated catalog login, then local
Ollama if reachable. `CODEBUDDY_PROVIDER_FALLBACK_LOCAL_ONLY=true` skips cloud
backups. To keep Code Buddy's own network requests on this computer, set
[`CODEBUDDY_LOCAL_ONLY=true`](#local-only-mode) before starting it.

A key is only sent to the address it was resolved for. With `--base-url`,
`--profile` or an alias `base_url`, a local server receives a placeholder; for a
remote proxy, pass `--api-key` or set the environment variable of the provider at
that address. Otherwise the command stops with a message. The commands that start no
session (`goal`, `loop`, `dev`, `research`, `flow`, `papers`, `acp`…) follow the same
rule; write these options before the name of the command.

On switch the backup model receives the same system prompt retruncated to its
budget, a compacted history if its window is smaller, a resume note, and a
repaired tool-call transcript. Health lives in `~/.codebuddy/provider-health.json`.
`buddy doctor` and `buddy whoami` show benched providers. A `provider:fallback`
bus event is re-emitted as a sensory percept so a rule can alert Telegram.

The original provider is retried on the **next** turn once `resetsAt` has passed
— never in the middle of a turn.

## Hermes-Style Auxiliary Providers

Side tasks can resolve an independent provider/model pair without changing the
main chat model. The resolver lives in `src/providers/auxiliary-provider.ts` and
uses the same runtime catalog as the main provider path. Supported task slots:
`vision`, `browser_vision`, `web_extract`, `approval`, `compression`,
`skills_hub`, `mcp`, `triage_specifier`, `session_title`, and `semantic_review`.

Provider values follow Hermes semantics:

- `auto` uses the main provider when provided; vision/browser vision prefer
  OpenRouter when `OPENROUTER_API_KEY` is configured. Semantic review is the
  privacy exception: it stays on the main conversation provider unless an
  independent provider is selected explicitly.
- `main` forces the active chat provider.
- Any runtime provider id or alias, such as `openrouter`, `glm`, `kimi`,
  `openai-codex`, `dashscope`, or `hf`, resolves through the catalog.

Examples:

```bash
CODEBUDDY_AUXILIARY_COMPRESSION_PROVIDER=openrouter
CODEBUDDY_AUXILIARY_COMPRESSION_MODEL=openrouter/pareto-code
CODEBUDDY_AUXILIARY_COMPRESSION_API_KEY=...
CODEBUDDY_AUXILIARY_COMPRESSION_EXTRA_BODY='{"provider":{"sort":"throughput"}}'

AUXILIARY_VISION_MODEL=openai/gpt-4o
CODEBUDDY_AUXILIARY_WEB_EXTRACT_PROVIDER=main
CODEBUDDY_AUXILIARY_WEB_EXTRACT_TIMEOUT_MS=360000

# Optional remote critic for Lisa's developed answers. Explicit selection opts
# the canonical turn into that provider's processing/retention policy. A failed
# first audit permits one revision, followed by one verification audit.
CODEBUDDY_SEMANTIC_GATE=auto
CODEBUDDY_AUXILIARY_SEMANTIC_REVIEW_PROVIDER=openrouter
CODEBUDDY_AUXILIARY_SEMANTIC_REVIEW_MODEL=openrouter/free
CODEBUDDY_AUXILIARY_SEMANTIC_REVIEW_API_KEY=...
CODEBUDDY_AUXILIARY_SEMANTIC_REVIEW_TIMEOUT_MS=12000
```

## Auth Profile Manager

Manage multiple API keys per provider with rotation strategies:

```bash
buddy auth-profile list                   # List profiles
buddy auth-profile add <id> <provider>    # Add a profile
buddy auth-profile remove <id>            # Remove a profile
buddy auth-profile reset                  # Reset all cooldowns
```

Supports round-robin, priority, and random rotation strategies with session stickiness and exponential backoff on failures.

## Hermes-Style Provider Notes

The runtime catalog stores the same pieces Hermes surfaces in provider config:
canonical provider id, aliases, auth mode, API mode, env key names, base URL,
default model, and runtime support. Direct providers all flow through the main
`CodeBuddyClient` path: ChatGPT OAuth Responses, Gemini native, or OpenAI-
compatible chat completions.

Providers that require non-standard request signing or account/OAuth flows are
kept out of the direct path until their transport exists. Azure OpenAI, AWS
Bedrock, and GitHub Copilot are therefore still marked plugin-native rather
than silently pretending to be OpenAI-compatible.

### OpenRouter Provider Routing

When `baseURL` resolves to OpenRouter, Code Buddy passes provider routing
preferences through the OpenRouter `provider` request field. Configure them with
environment variables:

```bash
OPENROUTER_PROVIDER_SORT=latency              # price | throughput | latency
OPENROUTER_PROVIDER_ONLY=Anthropic,Google     # allowlist
OPENROUTER_PROVIDER_IGNORE=Azure              # denylist
OPENROUTER_PROVIDER_ORDER=Anthropic,Google    # priority order
OPENROUTER_PROVIDER_REQUIRE_PARAMETERS=true
OPENROUTER_PROVIDER_DATA_COLLECTION=deny      # allow | deny
OPENROUTER_PROVIDER_ALLOW_FALLBACKS=false
```

`CODEBUDDY_OPENROUTER_PROVIDER_*` aliases are also accepted. These options only
affect OpenRouter; direct Anthropic, Gemini, OpenAI, local, and custom endpoints
ignore them. All of them are opt-in: unset, the request is unchanged.

OpenRouter may serve the same model from a different sub-provider on the next
request. That hop drops the prompt cache even when the prompt is identical.
`OPENROUTER_PROVIDER_ORDER` (for example `Together`) pins the sub-provider so
the cache can hit. Leave it unset unless you want that pin.

## Provider Onboarding

New providers go through a 5-phase lifecycle: auth validation, wizard onboarding, model discovery, model picker, and configuration. Bundled providers (OpenRouter, GitHub Copilot, Ollama, vLLM) are loaded automatically via `loadBundledProviders()`.

## Choosing a local model

Start the server and install a chat model, then run `buddy provider use ollama`,
`buddy provider use lmstudio`, `buddy provider use lemonade` or `buddy provider use vllm`.
The command checks that server without sending a key. It keeps a saved choice
that the server still lists. Ollama uses the same tool support, size and memory
checks as `buddy doctor --fix`. Stop affected processes first. [Automatic repairs can download an Ollama model and delete `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs).
The other servers list models already served
through their OpenAI-compatible API and may omit weight sizes.

If the server does not answer, has no models or offers no suitable automatic
choice, the command exits with status 1 and leaves the previous selection intact.
To choose a specific name, use `buddy provider use ollama --model <name>` or
`buddy provider model <name>` on the active server. Both commands keep the
exact name and warn if the server does not list it or cannot be checked within
1.5 seconds. An authenticated catalog may need an explicit choice.

`buddy models list` and `buddy models roles` show the startup choice and its
source. A saved name still needs to pass the Ollama check on the first request.
If it is missing, choose one of the displayed names with `buddy provider model <name>`.
If `OLLAMA_MODEL` is set, change or unset it first. To inspect limits, run
`buddy models show <name>`. The CLI defaults to English. Set `CODEBUDDY_LOCALE=fr`
for French model views and the missing-model message.

A request rejected before dispatch costs zero. An error after dispatch can
still carry an estimated charge.

## Local-only mode

Set `CODEBUDDY_LOCAL_ONLY=true` before starting the CLI, server, daemon, MCP or
Cowork. Restart to change the policy. The main model, discovery, fallbacks,
HTTP hooks, remote MCP transports, integrations, updates and telemetry share the
same restriction. Install the models and tools you need beforehand.

The Node processes check outgoing TCP (including TLS), UDP and DNS before
sending anything. This covers Node's built-in fetch as well as clients using
Node sockets. They accept `localhost`, `127.0.0.0/8` and `::1`. Unix sockets,
named pipes and listening on a configured interface remain available. LAN and
Tailscale peers are remote. The configured proxy is skipped. OmniRoute forwards
requests off the machine, so its default port and any configured local port are
excluded. Cowork also filters web requests in its default Chromium session.

Code Buddy refuses built-in operations such as `buddy login xai`,
`buddy install-gui`, automatic npm installation in project templates,
Cowork marketplace installation, Browserbase sessions and public tunnels.
The internal Git helpers block push, pull, fetch, clone and ls-remote.
Docker registry push and pull, Kubernetes cluster operations and yt-dlp
storyboard downloads are also blocked. The dependency vulnerability scanner,
Lima image setup and audio or video downloads refuse to launch. The SSH sandbox
checks the configured destination and accepts only loopback with client
configuration disabled. A command chosen by you or the agent
can still run. **External programs have their own network access.** This includes shell hooks, scheduled
scripts, user-configured stdio MCP servers, Git, npm and build scripts, Python
and notebooks, local voice workers, SSH, Docker, Kubernetes, ADB, browsers and
their extensions. Native modules and local services can also make their own
connections. A local service can forward data elsewhere. Use operating system
network isolation if those programs must stay offline too. Configure listening
addresses and authentication separately to control incoming connections.

For connected UDP sends, wait for the socket's `connect` event before sending
a buffer slice. The local guard uses Node's argument validation and discards
custom TCP and UDP lookup functions.

## Request models on retained connections

A temporary model selection applies to one request. The server verifies the
selection before starting a response or a stream. Direct WebSocket tool calls
also wait for the connection default to be restored. If restoring the original
model fails, a request without a model retries that selection and fails if the
original model is still unavailable. An explicit request for another available model can proceed on
the same connection. It does not change the default. The server retries
restoration after that turn.

## Model limits

For model limits, an explicit user setting takes precedence over the runtime's
measurement or provider data, followed by the public catalogue, a named model
profile, a generic pattern and finally a conservative default. Refreshing a
model list keeps the measured window for that address and model until a newer
measurement replaces it. Unknown Messages models use adaptive thinking or
mid-conversation system instructions only when explicitly supported.
