# Code Buddy features

This catalogue covers **91 curated user-facing capabilities** in the current source checkout. “Wired” means the source files and declared entrypoint checks exist. “Tested locally” means a real command or agent turn ran under an isolated HOME and has a trace. No feature is claimed as deployed from this checkout. Benefits describe what the wired capability is intended to offer; live evidence covers only the scenario named in its trace.

Evidence: Internal validation record (not included in the public tree) · Internal validation record (not included in the public tree).

## Agent and tools

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `resource-catalog-tool` — Outil de sélection des ressources | Find available resources for an agent task. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-code-explorer` — Code Explorer integration | Inspect code relationships and session sync. | **Wired** | Internal validation record (not included in the public tree) |
| `cli-tools` — Tool availability | Inspect effective tools and tool profiles. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-autonomous-code` — Guarded coding cell | Run a guarded autonomous coding contract. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-dev` — Developer workflows | Run guided plan, implementation and verification flows. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-skills` — Installed skills | List installed skill packages and their origin. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-bundles` — Skill bundles | Group skills under a named command. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-lsp` — LSP diagnostics | Inspect language-server diagnostics. | **Failed live run** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `tool-web-search` — Web search | Retrieve web search results for an agent task. | **Wired** | Internal validation record (not included in the public tree) |
| `tool-browser` — Browser automation | Navigate pages through an agent browser tool. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `tool-deep-research` — Deep research | Prepare a sourced multi-step research report. | **Wired** | Internal validation record (not included in the public tree) |
| `tool-verify` — Verification tool | Ask the agent to verify a concrete result. | **Wired** | Internal validation record (not included in the public tree) |
| `agent-loop` — Agent tool loop | Continue a request across model replies and tool results. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `tool-read-file` — File reading | Let the agent read a workspace file before answering. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `context-tool-selection` — Tool selection | Select task-relevant tools while retaining tool search. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## Providers and failover

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `cli-auth-profile` — Authentication profiles | Manage provider authentication profiles. | **Failed live run** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `provider-ollama` — Local Ollama provider | Use a locally served model without a paid API key. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `provider-failover` — Provider failover | Switch to a configured provider when an eligible failure occurs. | **Wired** | Internal validation record (not included in the public tree) |
| `provider-chatgpt-oauth` — ChatGPT OAuth provider | Use a ChatGPT authenticated Responses backend. | **Wired** | Internal validation record (not included in the public tree) |
| `provider-gemini-cli` — Gemini CLI provider | Use a local Gemini CLI subprocess as a model route. | **Wired** | Internal validation record (not included in the public tree) |
| `provider-agy-cli` — AGY CLI provider | Use an AGY CLI subprocess as a model route. | **Wired** | Internal validation record (not included in the public tree) |

## Context and memory

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `cli-curator` — Local curator | Review proposed maintenance for memory, skills and costs. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-identity` — Agent identity files | Manage local agent identity and user files. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-session` — Saved sessions | Manage stored conversations and resumes. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-user-model` — User preference model | Review a structured model of work preferences. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `context-compaction` — Context compaction | Keep long conversations within a model context budget. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `memory-ckg` — Collective knowledge graph | Recall shared knowledge through the CKG. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `context-checkpoints` — Session checkpoints | Create checkpoints and rewind agent changes. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## Fleet

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `fleet-cli` — Commandes de la flotte | Inspect and operate the multi-agent fleet from the terminal. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-ruche` — Signed coordination | Exchange signed coordination messages. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-device` — Remote device nodes | Manage SSH, ADB and local device nodes. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-nodes` — Companion app nodes | Manage connected desktop and mobile nodes. | **Failed live run** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `fleet-peer-chat` — Peer chat | Send a model request to a connected fleet peer. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `fleet-peer-tools` — Peer read-only tools | Request an allowed read-only tool on a peer. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `fleet-peer-sessions` — Multi-turn peer sessions | Continue a conversation with a fleet peer across turns. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## Server and API

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `http-health` — Route HTTP de santé | Check the HTTP server health endpoint. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-gateway-pairing` — Gateway pairing approval | Approve or reject gateway device pairing. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-acp` — Editor agent protocol | Expose an agent over ACP stdio to an editor. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-proxy` — OpenAI-compatible proxy | Expose an OpenAI-compatible proxy to clients. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-token` — API token | Mint a signed API access token. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-pair` — Android pairing | Pair an Android authenticator locally. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-devices` — Android devices | List and revoke paired authenticators. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `http-chat` — Chat HTTP API | Send a chat request over HTTP. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `http-sessions` — Sessions HTTP API | Inspect and manage saved sessions over HTTP. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `http-memory` — Memory HTTP API | Read and update agent memory over HTTP. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `http-a2a` — A2A task API | Exchange agent tasks over the A2A endpoint. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## Cowork

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `cowork-studio` — App Studio | Iterate on an app in the desktop studio. | **Wired** | Internal validation record (not included in the public tree) |
| `cowork-video-studio` — Video Studio | Organize video work in a desktop view. | **Wired** | Internal validation record (not included in the public tree) |
| `cowork-desktop-chat` — Desktop chat | Continue a session in the Cowork desktop workspace. | **Wired** | Internal validation record (not included in the public tree) |
| `cowork-desktop-assistant` — Desktop assistant | Open the companion view in Cowork. | **Wired** | Internal validation record (not included in the public tree) |
| `cowork-desktop-settings` — Desktop settings | Adjust Cowork settings in the desktop window. | **Wired** | Internal validation record (not included in the public tree) |

## Self-improvement and DGM

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `cli-improve` — Empirical improvement | Run guarded learning experiments. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-evolve` — Evolution experiments | Propose and review code variants through explicit commands. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `dgm-learning-cycle` — Learning cycle | Try a bounded learning cycle from the improve command. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `dgm-authored-tools` — Authored tool experiments | Evaluate proposed agent tools with the improve command. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `dgm-evolve-propose` — Evolution proposals | Inspect a proposed code-evolution experiment. | **Wired** | Internal validation record (not included in the public tree) |
| `dgm-capability-benchmark` — Capability benchmark | Measure a selected model on a curated capability scenario. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## Sensory and companion

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `telegram-channel` — Canal Telegram | Connect conversations through Telegram. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-speak` — Speech synthesis | Generate spoken output from text. | **Wired** | Internal validation record (not included in the public tree) |
| `cli-assistant` — Voice assistant | Configure the Lisa voice assistant. | **Wired** | Internal validation record (not included in the public tree) |
| `cli-heartbeat` — Heartbeat engine | Inspect and configure periodic agent wakeups. | **Failed live run** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-screen` — Screen capture | Capture or watch desktop activity. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-companion` — Companion settings | Configure companion behaviour and voice. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `sensory-voice-loop` — Voice conversation loop | Turn heard speech into a spoken companion response. | **Wired** | Internal validation record (not included in the public tree) |

## Video and media

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `cli-film` — Film production | Assemble scene clips into a film. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `tool-image-generate` — Image generation | Request image generation through a configured provider. | **Wired** | Internal validation record (not included in the public tree) |
| `tool-video-generate` — Video generation | Request a video clip through a configured backend. | **Wired** | Internal validation record (not included in the public tree) |
| `tool-understand-video` — Video understanding | Extract information from video with configured media tools. | **Failed live run** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `media-film-assemble` — Film assembly | Assemble prepared clips with transitions and audio. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `media-video-stitch` — Video clip stitching | Combine prepared clips with transitions. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## Security

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `cli-security` — Security audit | Audit the local project and profile security. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-groups` — Group chat security | Configure group chat access controls. | **Failed live run** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-policy` — Policy diagnostics | Inspect and repair policy findings by domain. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-secrets` — Encrypted secrets vault | Manage credentials in the local encrypted vault. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-approvals` — Action approvals | Review pending tool and action approvals. | **Wired** | Internal validation record (not included in the public tree) |
| `security-sandbox` — Native shell sandbox | Confine shell commands when native sandbox mode is enabled. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `security-skill-firewall` — Skill firewall | Scan skills for risky capabilities before use. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |

## CLI and workflows

| Feature | User benefit | State | Evidence |
|---|---|---|---|
| `catalog-status` — Catalogue des états et preuves | Inspect the evidence level of tracked features before presenting them. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-daemon` — Background daemon | Run Code Buddy as a managed background process. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-trigger` — Event triggers | Configure event-driven agent responses. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-widgets` — Conversation widgets | Manage inline conversation widgets. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-hub` — Skills marketplace | Search and manage shared skills. | **Wired** | Internal validation record (not included in the public tree) |
| `cli-triage` — Support bundle | Create a redacted local diagnostic bundle. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-hermes` — Hermes profile | Inspect the native Hermes-style agent profile. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-config` — Configuration | Inspect effective configuration and missing settings. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-run` — Run observability | Inspect traces and replay agent runs. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-cron` — Scheduled jobs | Create and manage scheduled jobs. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-insights` — Usage insights | Inspect token, cost and activity metrics. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-deploy` — Web deployment workflow | Prepare a web deployment through a CLI workflow. | **Wired** | Internal validation record (not included in the public tree) |
| `cli-provision` — Project provisioning | Prepare database and authentication for a generated project. | **Tested locally** | Internal validation record (not included in the public tree); Internal validation record (not included in the public tree) |
| `cli-update` — Update channels | Inspect available update channels. | **Wired** | Internal validation record (not included in the public tree) |

## Limits

Most capabilities need a service, a second peer, media, hardware, credentials, or an Electron session before a live verdict is possible. See the per-feature reason in the Internal validation record (not included in the public tree) and the Internal validation record (not included in the public tree). The automatic CLI/tool discovery adds more names with **unknown** implementation status; they are not part of these 91 claims.
