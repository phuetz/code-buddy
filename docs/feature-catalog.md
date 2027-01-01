# Code Buddy features

This catalogue covers **91 curated user-facing capabilities** in the current source checkout. “Wired” means the source files and declared entrypoint checks exist. “Tested locally” means a real command or agent turn ran under an isolated HOME and has a trace. No feature is claimed as deployed from this checkout. Benefits describe what the wired capability is intended to offer; live evidence covers only the scenario named in its trace.

The underlying test logs are not distributed. [Check the local catalogue](catalog/README.md) to see what your installation can verify.

## Agent and tools

| Feature | User benefit | State |
|---|---|---|
| `resource-catalog-tool` — Outil de sélection des ressources | Find available resources for an agent task. | **Tested locally** |
| `cli-code-explorer` — Code Explorer integration | Inspect code relationships and session sync. | **Wired** |
| `cli-tools` — Tool availability | Inspect effective tools and tool profiles. | **Tested locally** |
| `cli-autonomous-code` — Guarded coding cell | Run a guarded autonomous coding contract. | **Tested locally** |
| `cli-dev` — Developer workflows | Run guided plan, implementation and verification flows. | **Tested locally** |
| `cli-skills` — Installed skills | List installed skill packages and their origin. | **Tested locally** |
| `cli-bundles` — Skill bundles | Group skills under a named command. | **Tested locally** |
| `cli-lsp` — LSP diagnostics | Inspect language-server diagnostics. | **Failed live run** |
| `tool-web-search` — Web search | Retrieve web search results for an agent task. | **Wired** |
| `tool-browser` — Browser automation | Navigate pages through an agent browser tool. | **Tested locally** |
| `tool-deep-research` — Deep research | Prepare a sourced multi-step research report. | **Wired** |
| `tool-verify` — Verification tool | Ask the agent to verify a concrete result. | **Wired** |
| `agent-loop` — Agent tool loop | Continue a request across model replies and tool results. | **Tested locally** |
| `tool-read-file` — File reading | Let the agent read a workspace file before answering. | **Tested locally** |
| `context-tool-selection` — Tool selection | Select task-relevant tools while retaining tool search. | **Tested locally** |

## Providers and failover

| Feature | User benefit | State |
|---|---|---|
| `cli-auth-profile` — Authentication profiles | Manage provider authentication profiles. | **Failed live run** |
| `provider-ollama` — Local Ollama provider | Use a locally served model without a paid API key. | **Tested locally** |
| `provider-failover` — Provider failover | Switch to a configured provider when an eligible failure occurs. | **Wired** |
| `provider-chatgpt-oauth` — ChatGPT OAuth provider | Use a ChatGPT authenticated Responses backend. | **Wired** |
| `provider-gemini-cli` — Gemini CLI provider | Use a local Gemini CLI subprocess as a model route. | **Wired** |
| `provider-agy-cli` — AGY CLI provider | Use an AGY CLI subprocess as a model route. | **Wired** |

## Context and memory

| Feature | User benefit | State |
|---|---|---|
| `cli-curator` — Local curator | Review proposed maintenance for memory, skills and costs. | **Tested locally** |
| `cli-identity` — Agent identity files | Manage local agent identity and user files. | **Tested locally** |
| `cli-session` — Saved sessions | Manage stored conversations and resumes. | **Tested locally** |
| `cli-user-model` — User preference model | Review a structured model of work preferences. | **Tested locally** |
| `context-compaction` — Context compaction | Keep long conversations within a model context budget. | **Tested locally** |
| `memory-ckg` — Collective knowledge graph | Recall shared knowledge through the CKG. | **Tested locally** |
| `context-checkpoints` — Session checkpoints | Create checkpoints and rewind agent changes. | **Tested locally** |

## Fleet

| Feature | User benefit | State |
|---|---|---|
| `fleet-cli` — Commandes de la flotte | Inspect and operate the multi-agent fleet from the terminal. | **Tested locally** |
| `cli-ruche` — Signed coordination | Exchange signed coordination messages. | **Tested locally** |
| `cli-device` — Remote device nodes | Manage SSH, ADB and local device nodes. | **Tested locally** |
| `cli-nodes` — Companion app nodes | Manage connected desktop and mobile nodes. | **Failed live run** |
| `fleet-peer-chat` — Peer chat | Send a model request to a connected fleet peer. | **Tested locally** |
| `fleet-peer-tools` — Peer read-only tools | Request an allowed read-only tool on a peer. | **Tested locally** |
| `fleet-peer-sessions` — Multi-turn peer sessions | Continue a conversation with a fleet peer across turns. | **Tested locally** |

## Server and API

| Feature | User benefit | State |
|---|---|---|
| `http-health` — Route HTTP de santé | Check the HTTP server health endpoint. | **Tested locally** |
| `cli-gateway-pairing` — Gateway pairing approval | Approve or reject gateway device pairing. | **Tested locally** |
| `cli-acp` — Editor agent protocol | Expose an agent over ACP stdio to an editor. | **Tested locally** |
| `cli-proxy` — OpenAI-compatible proxy | Expose an OpenAI-compatible proxy to clients. | **Tested locally** |
| `cli-token` — API token | Mint a signed API access token. | **Tested locally** |
| `cli-pair` — Android pairing | Pair an Android authenticator locally. | **Tested locally** |
| `cli-devices` — Android devices | List and revoke paired authenticators. | **Tested locally** |
| `http-chat` — Chat HTTP API | Send a chat request over HTTP. | **Tested locally** |
| `http-sessions` — Sessions HTTP API | Inspect and manage saved sessions over HTTP. | **Tested locally** |
| `http-memory` — Memory HTTP API | Read and update agent memory over HTTP. | **Tested locally** |
| `http-a2a` — A2A task API | Exchange agent tasks over the A2A endpoint. | **Tested locally** |

## Cowork

| Feature | User benefit | State |
|---|---|---|
| `cowork-studio` — App Studio | Iterate on an app in the desktop studio. | **Wired** |
| `cowork-video-studio` — Video Studio | Organize video work in a desktop view. | **Wired** |
| `cowork-desktop-chat` — Desktop chat | Continue a session in the Cowork desktop workspace. | **Wired** |
| `cowork-desktop-assistant` — Desktop assistant | Open the companion view in Cowork. | **Wired** |
| `cowork-desktop-settings` — Desktop settings | Adjust Cowork settings in the desktop window. | **Wired** |

## Self-improvement and DGM

| Feature | User benefit | State |
|---|---|---|
| `cli-improve` — Empirical improvement | Run guarded learning experiments. | **Tested locally** |
| `cli-evolve` — Evolution experiments | Propose and review code variants through explicit commands. | **Tested locally** |
| `dgm-learning-cycle` — Learning cycle | Try a bounded learning cycle from the improve command. | **Tested locally** |
| `dgm-authored-tools` — Authored tool experiments | Evaluate proposed agent tools with the improve command. | **Tested locally** |
| `dgm-evolve-propose` — Evolution proposals | Inspect a proposed code-evolution experiment. | **Wired** |
| `dgm-capability-benchmark` — Capability benchmark | Measure a selected model on a curated capability scenario. | **Tested locally** |

## Sensory and companion

| Feature | User benefit | State |
|---|---|---|
| `telegram-channel` — Canal Telegram | Connect conversations through Telegram. | **Tested locally** |
| `cli-speak` — Speech synthesis | Generate spoken output from text. | **Wired** |
| `cli-assistant` — Voice assistant | Configure the Lisa voice assistant. | **Wired** |
| `cli-heartbeat` — Heartbeat engine | Inspect and configure periodic agent wakeups. | **Failed live run** |
| `cli-screen` — Screen capture | Capture or watch desktop activity. | **Tested locally** |
| `cli-companion` — Companion settings | Configure companion behaviour and voice. | **Tested locally** |
| `sensory-voice-loop` — Voice conversation loop | Turn heard speech into a spoken companion response. | **Wired** |

## Video and media

| Feature | User benefit | State |
|---|---|---|
| `cli-film` — Film production | Assemble scene clips into a film. | **Tested locally** |
| `tool-image-generate` — Image generation | Request image generation through a configured provider. | **Wired** |
| `tool-video-generate` — Video generation | Request a video clip through a configured backend. | **Wired** |
| `tool-understand-video` — Video understanding | Extract information from video with configured media tools. | **Failed live run** |
| `media-film-assemble` — Film assembly | Assemble prepared clips with transitions and audio. | **Tested locally** |
| `media-video-stitch` — Video clip stitching | Combine prepared clips with transitions. | **Tested locally** |

## Security

| Feature | User benefit | State |
|---|---|---|
| `cli-security` — Security audit | Audit the local project and profile security. | **Tested locally** |
| `cli-groups` — Group chat security | Configure group chat access controls. | **Failed live run** |
| `cli-policy` — Policy diagnostics | Inspect and repair policy findings by domain. | **Tested locally** |
| `cli-secrets` — Encrypted secrets vault | Manage credentials in the local encrypted vault. | **Tested locally** |
| `cli-approvals` — Action approvals | Review pending tool and action approvals. | **Wired** |
| `security-sandbox` — Native shell sandbox | Confine shell commands when native sandbox mode is enabled. | **Tested locally** |
| `security-skill-firewall` — Skill firewall | Scan skills for risky capabilities before use. | **Tested locally** |

## CLI and workflows

| Feature | User benefit | State |
|---|---|---|
| `catalog-status` — Catalogue des états et preuves | Inspect the evidence level of tracked features before presenting them. | **Tested locally** |
| `cli-daemon` — Background daemon | Run Code Buddy as a managed background process. | **Tested locally** |
| `cli-trigger` — Event triggers | Configure event-driven agent responses. | **Tested locally** |
| `cli-widgets` — Conversation widgets | Manage inline conversation widgets. | **Tested locally** |
| `cli-hub` — Skills marketplace | Search and manage shared skills. | **Wired** |
| `cli-triage` — Support bundle | Create a redacted local diagnostic bundle. | **Tested locally** |
| `cli-hermes` — Hermes profile | Inspect the native Hermes-style agent profile. | **Tested locally** |
| `cli-config` — Configuration | Inspect effective configuration and missing settings. | **Tested locally** |
| `cli-run` — Run observability | Inspect traces and replay agent runs. | **Tested locally** |
| `cli-cron` — Scheduled jobs | Create and manage scheduled jobs. | **Tested locally** |
| `cli-insights` — Usage insights | Inspect token, cost and activity metrics. | **Tested locally** |
| `cli-deploy` — Web deployment workflow | Prepare a web deployment through a CLI workflow. | **Wired** |
| `cli-provision` — Project provisioning | Prepare database and authentication for a generated project. | **Tested locally** |
| `cli-update` — Update channels | Inspect available update channels. | **Wired** |

## Limits

Most capabilities need a service, a second peer, media, hardware, credentials, or an Electron session before a live verdict is possible. The automatic CLI/tool discovery adds more names with **unknown** implementation status; they are not part of these 91 claims.
