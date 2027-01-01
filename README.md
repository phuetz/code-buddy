<div align="center">

# Code Buddy 2

**A local-first AI coding agent that can also run as a fleet, a desktop app, and a companion.**
It reads your repository, writes code, runs commands, and you can watch it work — on your machine,
with a local [Ollama](https://ollama.com) model or through an existing ChatGPT subscription.

<p>
  <a href="https://www.npmjs.com/package/@phuetz/code-buddy"><img src="https://img.shields.io/npm/v/@phuetz/code-buddy.svg?style=flat-square&color=ff6b6b&label=version" alt="npm version"/></a>
  <a href="https://github.com/phuetz/code-buddy/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/phuetz/code-buddy/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BSL_1.1-feca57.svg?style=flat-square" alt="License: Business Source License 1.1"/></a>
</p>

[Français — aperçu de la mémoire et de l’apprentissage](README.fr.md) ·
[What Code Buddy is](#what-code-buddy-is) ·
[Install](#install) ·
[First run](#first-run) ·
[Opt-in](#opt-in) ·
[Not ready](#not-ready) ·
[License](#license) ·
[Documentation](#documentation)



<p>
  <a href="https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/assets/code-buddy-architecture.svg"><img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.1/docs/assets/code-buddy-architecture.svg" width="900" alt="Code Buddy 2 architecture: interfaces, agent runtime, tools, provider routing, and the engineering loop"/></a>
  <br/>
  <sub>The big picture: interfaces, the agentic runtime, tools and providers, and the loop that turns an idea into an improvement.</sub>
</p>

</div>

---

## Install

```bash
npm i -g @phuetz/code-buddy
buddy login
buddy
```

You need Node.js ≥ 22.23.4. We recommend Node 24.24.0 or later in the 24.x series.
On Windows, use PowerShell 7 or cmd.exe. WSL is optional. If PowerShell blocks
`npm.ps1`, use `npm.cmd` and keep your execution policy. See the
[Windows shell examples](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/getting-started.md#windows-shells-powershell-7-and-cmdexe).

Use the scoped package name shown above. `buddy login` uses your ChatGPT
subscription without an API key, subject to your plan's limits. Then `buddy` starts chat.

`buddy login xai` signs in to xAI instead. For local inference, start
[Ollama](https://ollama.com) on this machine and choose it in `buddy onboard`.
Selecting a local model does not restrict network access. See the
[local-only mode and its limits](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/providers.md#local-only-mode).
`buddy doctor` reports readiness. Before running `buddy doctor --fix`, stop affected
processes. [Automatic repairs can download an Ollama model and delete `.lock`
and `.pid` files without confirmation](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/install.md#before-automatic-repairs).
Use `buddy provider use ollama` to switch from another saved provider.

On Linux and macOS, you can also use the installer. It recognizes x64, arm64
and armv7l and needs a compatible Node.js installation or an available Node.js
download for your platform.

```bash
curl -fsSL https://raw.githubusercontent.com/phuetz/code-buddy/main/install.sh | sh
```

This tree is **2.4.1**. Both methods request the published package by default
without pinning this version. Compare `npm view @phuetz/code-buddy version`
with `buddy --version` to check what you installed.

### Install from source

The published package can lag this repository. To track the source, run

```bash
git clone https://github.com/phuetz/code-buddy.git
cd code-buddy
npm ci
npm run build
node dist/cli-boot.js --version
```

Git is needed for cloning and Git features. Run `node dist/cli-boot.js` from that
directory, or optionally run `npm link` to expose `buddy` globally (it writes
into npm's global prefix). For cache-only installation, use `npm ci --offline`;
an `ENOTCACHED` error means the cache is incomplete, so the build cannot proceed.
Dependency install scripts can still download native binaries. If the ripgrep
download fails with HTTP 403, see the [source-install workaround and its feature limits](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/install.md#ripgrep-download-blocked-during-npm-ci).

The **Cowork** desktop app is **not in the npm package**. Use a Cowork AppImage
or a built source checkout with Node.js ≥ 22.23.4. From the repository root, run
`node dist/cli-boot.js install-gui` and then `node dist/cli-boot.js gui`.
From the npm package, `buddy install-gui` stops with an error and installs nothing.
Details in [Getting started](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/getting-started.md#onboarding-the-cowork-gui-ollama).

---

## First run

A real task, start to finish. `buddy loop` plans, edits, and runs your verification command; success
requires that command to exit 0, while budget exhaustion (turns or cost), stagnation, or an error stops
the loop without success:

```bash
buddy loop "make the failing tests pass" --verify-cmd "npm test"
```

Other paths worth knowing on day one:

```bash
buddy try                             # coding demo: attempts FizzBuzz against provided failing tests
buddy try --use-api-key                # use OPENAI_API_KEY, ANTHROPIC_API_KEY or GROK_API_KEY (billed by provider)
buddy -p "explain the entry point"    # one-shot, headless — good for scripts and CI
buddy research "map this repository"  # direct in non-interactive mode; --wide (also implied by --json, --checkpoint, --resume) runs parallel workers
buddy cost --latency                  # measured per-model TTFT/TTFM, read-only
```

<p align="center">
  <img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.1/docs/assets/showcase-try.gif" alt="Earlier buddy try recording — a coding demo with independent verification" width="760"/>
</p>

### Parallel sub-agents and self-improvement

In a session, `/batch <goal>` splits independent work across multiplexed sub-agents; each unit is a
real bounded agent, not a bare completion. `CODEBUDDY_BATCH_CONCURRENCY` caps how many run at once
(default `1`).

`buddy improve status` reports the local self-improvement state. The `cycle`,
`tools`, `skills`, `strategies` and `loop` subcommands are **propose-only** by default.
Set `CODEBUDDY_SELF_IMPROVE=true` and pass `--apply` to keep validated results
for one run. With the variable unset, `--apply` is refused.
**`CODEBUDDY_SELF_IMPROVE=auto-apply` can keep validated changes even without `--apply`.**
In that case, `cycle` and `loop` do not commit lessons to the Git learning store.

`buddy improve skills-list` lists authored skills. `buddy improve skills-consolidate`
can call a model to preview a merge. Its separate `--apply` flag requests
installation of the merged skill and archival of the originals.

---

## What Code Buddy is

### One minute with Lisa · French presentation

[![Lisa introduces Code Buddy and its installation command](https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.1/assets/site/lisa/presentation.jpg)](https://youtu.be/2XgFHxBeI8Q)

[Watch on YouTube](https://youtu.be/2XgFHxBeI8Q) · [MP4 alternative](https://www.agile-up.com/code-buddy/lisa/presentation.mp4) · [French subtitles](https://github.com/phuetz/code-buddy/blob/v2.4.1/assets/site/lisa/presentation.fr.srt)

Lisa introduces the multi-AI hub, installation and optional perception components. Edited on September 13, 2026 from an existing September 10 master, with a synthetic voice and portrait, illustrative footage and French captions. Illustrations are not execution evidence. Voice and robotics require additional components beyond the npm package.

Code Buddy combines a terminal coding agent with cloud, gateway and local model routing,
query-selected tools, and the following interfaces. Optional services require their documented
configuration; enabling a feature does not replace its permission checks.

This checkout is **2.4.1**. See the [changelog](CHANGELOG.md) for what changed since 2.2.0, and the
[2.4.1](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.1.md) and [2.4.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.0.md) release notes. Historical release notes describe [2.3.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.3.0.md)
and [2.2.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.2.0.md).

- **A multi-AI fleet hub.** Peers running `buddy server` observe each other's events and call each
  other's models: one-shot `peer.chat`, multi-turn `peer.chat-session.*`, and `peer.tool.invoke`
  for remote **read-only** tools. That last one passes three ordered gates — an allowlist, a
  per-tool `fleetSafe` flag, and a workspace root that **fails closed** when unset.
  Choose a root containing only files you intend to share. See [Fleet](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/fleet-guide.md).

- **Cowork, a desktop GUI.** An Electron app with a visual workflow runner, a media library and a
  video studio. It is a separate package needing Node.js ≥ 22.23.4 — see [Cowork](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/cowork.md).

- **Ten opt-in innovations.** Best-effort checks in a separate Git worktree before editing
  your files, per-turn time-travel sessions, falsifiable intent specs, pull-only knowledge-graph
  federation between peers, a capability self-benchmark, recoverable ("zoom-in") compaction,
  generative widgets, on-screen error watching, signed skill packages, and read-only multi-repo
  search. Index: [`docs/cb2/README.md`](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/cb2/README.md).

- **Learn from past runs.** Code Buddy benchmarks lessons, tests tools on
  visible and held-out cases, and checks strategies for safety, cost, performance
  and schema compliance. A skill preview can pass on content alone. Installation
  requires a measured gain in behavior without regression. Code evolution is separate.

- **A council that learns which model to trust.** Several models answer under a
  falsifiable-output contract, a judge scores them, and a scoreboard records which model wins
  which kind of task. The judge abstains rather than guess.

- **A perception layer.** A Rust sense daemon (audio, vision, screen, UI focus, heartbeat) feeds
  events to the agent over a loopback-only bridge; speech, camera reactions and spoken reminders
  build on it. It stays silent until you turn it on.

<p align="center">
  <img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.1/buddy-sense/docs/architecture.svg" alt="Sense modules feed a thalamus that coalesces events and broadcasts them to a WebSocket bridge" width="720"/>
</p>

---

## Import an existing configuration

If you have an OpenClaw installation, preview its migration to Code Buddy:

```bash
buddy hermes claw migrate
```

The command is a dry run by default; review the report before using `--apply`.
Use `--source <path>` to select an OpenClaw home. This importer targets OpenClaw
configuration and data; it does not import Hermes, Claude Code or Codex sessions.

---

## Use it from Claude Code (plugin, one command)

This repository is also a Claude Code plugin marketplace. It installs a skill
that teaches Claude Code how to drive `buddy` correctly (headless one-shot,
provider and model pinning, permission modes, the verify loop) and a read-only
MCP server exposing Code Buddy's tools:

```bash
npm i -g @phuetz/code-buddy
claude plugin marketplace add phuetz/code-buddy
claude plugin install code-buddy@code-buddy
# optional, same marketplace: the context filter
claude plugin install lm-resizer@code-buddy
```

Codex users can copy the skill from the globally installed npm package (no clone needed):

The following copy/removal commands use Bash. On Windows, use the PowerShell
equivalent below.

```bash
mkdir -p ~/.codex/skills
cp -Rn "$(npm root -g)/@phuetz/code-buddy/dist/skills/code-buddy" ~/.codex/skills/
```

Remove that Codex copy with `rm -r ~/.codex/skills/code-buddy`.

```powershell
$skills = Join-Path $HOME '.codex/skills'
$source = Join-Path (npm.cmd root -g) '@phuetz/code-buddy/dist/skills/code-buddy'
New-Item -ItemType Directory -Force -Path $skills | Out-Null
if (-not (Test-Path (Join-Path $skills 'code-buddy'))) {
  Copy-Item -LiteralPath $source -Destination $skills -Recurse
}
# To remove only this skill later:
# Remove-Item -LiteralPath (Join-Path $skills 'code-buddy') -Recurse
```

Remove the Claude Code plugins with `claude plugin uninstall code-buddy@code-buddy`
and, if installed, `claude plugin uninstall lm-resizer@code-buddy`.

## Memory and learning

Code Buddy keeps project/user memory, retrieves relevant lessons and can propose review-gated lesson candidates after substantial sessions. Authored skills can be inspected, improved and consolidated; code evolution evaluates variants in isolated worktrees. These change external state and inference-time behavior, not model weights.

Start with `buddy lessons candidate list`, `buddy lessons list`, `buddy improve status` and `buddy evolve list`. Council's role-based cooperation and the ToT/MCTS engine are separate mechanisms with their own execution paths and budgets. These mechanisms do not establish a measured productivity gain; evaluate them on your own tasks.

Read [activation conditions, source evidence and limitations](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/learning-mechanisms.md), or the [French overview](README.fr.md).

## Opt-in

Nothing in the table below is needed to chat with a local model. These switches
stay off until configured. Telemetry is off by default (`enabled: false`,
`level: none`). Sentry and OpenTelemetry require telemetry opt-in (for example
`/telemetry on`) and their respective `SENTRY_DSN` or `OTEL_EXPORTER_OTLP_ENDPOINT`.
`DO_NOT_TRACK=1` disables collection even when the saved setting is on.
Use `/telemetry status` to inspect this and `/telemetry off` to turn it off.

| Switch | What it turns on |
| --- | --- |
| `CODEBUDDY_PROVIDER=ollama` | Select Ollama. Check the server address if you need local inference. |
| `CODEBUDDY_MAX_CONTEXT` | Override the model context budget. Native Ollama chat requests pass it as `num_ctx`. Other endpoints may impose their own limits. |
| `CODEBUDDY_SELF_IMPROVE=true` | Enable the learned-layer proposal path. `true` stays propose-only; keeping validated changes needs explicit application authorization. The separate `buddy evolve` path can edit code in isolated worktrees. See [contracts](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/learning-mechanisms.md). |
| `CODEBUDDY_SHADOW_WORKSPACE=true` | Try proposed editor changes in a Git worktree. A failed check blocks the edit. Validation can be skipped with imported skills or when the worktree is unavailable. |
| `CODEBUDDY_TIMELINE` | Per-turn timeline; `buddy replay` inspects, restores or forks a session. |
| `CODEBUDDY_INTENTS` | Falsifiable versioned specs, so "done" stays re-provable later. |
| `CODEBUDDY_CONTEXT_ZOOM` | Compaction becomes recoverable — the agent can re-expand a summarised segment. |
| `CODEBUDDY_WORKSPACE` | Read-only search and read across several repositories. |
| `CODEBUDDY_SELF_BENCH` | Track capability over time and flag regressions. |
| `CODEBUDDY_CKG_SYNC` | Pull-only knowledge-graph sync between fleet peers (fail-closed on both sides). |
| `CODEBUDDY_COLLECTIVE_MEMORY` | Inject the shared cross-agent knowledge graph into context. |
| `CODEBUDDY_DIFF_REVIEW` | Use `static` or `full` to review supported editor changes before writing. Full review blocks the edit if review is unavailable. This does not cover shell commands. |
| `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT` | Required for remote read-only tools between peers. Unset ⇒ every `peer.tool.invoke` fails closed. |
| `CODEBUDDY_SENSORY=true` | Perception and companion wiring on `buddy server`. |
| `CODEBUDDY_SENSORY_ERRORWATCH` | Offer help when an error appears on screen — debounced, capped, never acts on its own. |
| `CODEBUDDY_TTS_VOICE` | Select a voice, for example a Piper model path. Other speech settings can also enable output. An `elevenlabs:` voice selects a cloud service. |
| `CODEBUDDY_INCLUDE_INTEROP_CONTEXT` | Also load interoperability context files (`CLAUDE.md`, `GEMINI.md`, `CONTEXT.md`, `INSTRUCTIONS.md`) into the system prompt. |
| `JWT_SECRET` | Required in production with server authentication enabled. |
| `buddy --yolo` or `/yolo on` | Full autonomy with guardrails. Setting `YOLO_MODE=true` alone only warns; it does not arm it. |

Signed skill exchange, generative widgets, council-learned routing and kernel sandboxing have
their own gates, listed in [`docs/cb2/README.md`](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/cb2/README.md) and
[Security](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/security.md).

---

## Not ready

Honest limits for a first-time visitor:

- **The npm release can lag this tree.** Releases use GitHub Actions trusted publication.
  Check `buddy --version`, the npm dist-tag and the corresponding Git tag when identifying a build.
- **CI runs Linux and Windows on pull requests.** macOS is added on pushes to `main` and `develop`, and on pull requests from a `publication/*` branch.
  The matrix uses Node.js 22 and 24. A local pass or an earlier platform recipe does not replace the CI results of this version.
- **Node.js ≥ 22.23.4 is the supported minimum** (`engines.node: >=22.23.4`); Node 24 (≥ 24.24.0) is
  recommended when working from source. `buddy doctor` warns below the security
  patch levels 22.24.0 on Node 22 and 24.24.0 on Node 24.
  Optional SVG charts use `d3-node` and `jsdom`. With jsdom 31 the supported
  Node ranges for charts are 22.23.4 or later in 22.x, 24.15.0 or later in 24.x, and 26 or later.
- **Cowork** is a separate install from a source checkout or an AppImage. The npm
  package does not include the GUI. Run `install-gui` from the built checkout.
- **Film production** needs `ffmpeg`. Narration can use local speech synthesis or an
  explicitly selected ElevenLabs voice. Scenes can stay silent if synthesis is unavailable.
- **`buddy loop` needs a model that really calls tools.** A very small model can stall or give up
  without ever turning the test suite green.
- **Fleet** is two processes and a JWT, not one flag. Remote tools expose nothing until the
  workspace root is set.
- **Voice and robot paths** need extra local binaries (speech-to-text, text-to-speech, optionally
  a camera). They do not come from `npm install`.
- **`better-sqlite3` is native.** The CLI can run without it. The SQL agent needs it
  to open SQLite files and can use `sql.js` for imported data. Cowork rebuilds
  the native module against Electron headers.

---

## Test suite

The suite is large and its count changes with the source revision. Run
`npm test -- tests/path/to/file.test.ts` for a focused check; see the CI result
for the commit you intend to use before treating the full suite as green.

## Part of a toolchain

<p align="center">
  <a href="https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/assets/infographic-ai-engineering-stack.webp"><img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.1/docs/assets/infographic-ai-engineering-stack.webp" width="900" alt="The AI engineering stack: Code Explorer understands the repository, lm-resizer protects the context budget, Code Buddy 2 acts with AI agents"/></a>
</p>

Code Buddy is the agent. Two sibling tools carry the context work around it: [lm-resizer](https://github.com/phuetz/lm-resizer) filters noisy command output before it reaches the model (Rust, Apache-2.0, `npm i @phuetz/lm-resizer`), and Code Explorer pre-indexes a repository into a queryable knowledge graph served over MCP (available as a service on private codebases — [agile-up.com](https://agile-up.com)). Understand, compress, act.

## License

Business Source License 1.1 — see [LICENSE](LICENSE). Self-host and personal / non-commercial use
are free; providing Code Buddy as a commercial service to third parties is not permitted. Converts
to Apache 2.0 on 2030-08-31. Cowork skills have [their own license terms](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/cowork.md#skill-licenses).

---

## Documentation

- **[Getting started](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/getting-started.md)** — first run, headless mode, sessions.
- **[Changelog](CHANGELOG.md)** — changes since 2.2.0 and earlier releases.
- **[Release notes 2.4.1](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.1.md)** — fixes since 2.4.0 (French).
- **[Release notes 2.4.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.4.0.md)** — previous release, upgrade checks first (French).
- **[Release notes 2.3.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.3.0.md)** — what changed, proofs and known limits (French).
- **[2.3.0 features and limits](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/whats-new-2.3.md)** — behavior and boundaries of the new features.
- **[Release notes 2.2.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.2.0.md)** — previous release and validation limits.
- **[Release notes 2.1.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.1.0.md)** — previous release.
- [Release notes 2.0.0](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/RELEASE-NOTES-2.0.0.md) — previous major release.
- [Install](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/install.md) — published npm, Docker/VPS, the one-command installer.
- [Commands](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/commands.md) · [Features](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/features.md) · [Security](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/security.md)
- [Cowork Desktop](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/cowork.md) · [Fleet](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/fleet-guide.md) · [Code Buddy 2 features](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/cb2/README.md)
- [Honest comparison](https://github.com/phuetz/code-buddy/blob/v2.4.1/docs/honest-comparison.md) — where other agents are still ahead.

[Report a bug](https://github.com/phuetz/code-buddy/issues) ·
[Discuss](https://github.com/phuetz/code-buddy/discussions) ·
[Star on GitHub](https://github.com/phuetz/code-buddy)
