<div align="center">

# Code Buddy 2

**A local-first AI coding agent that can also run as a fleet, a desktop app, and a companion.**
It reads your repository, writes code, runs commands, and you can watch it work — on your machine,
at $0 with [Ollama](https://ollama.com) or a ChatGPT subscription.

<p>
  <a href="https://www.npmjs.com/package/@phuetz/code-buddy"><img src="https://img.shields.io/npm/v/@phuetz/code-buddy.svg?style=flat-square&color=ff6b6b&label=version" alt="npm version"/></a>
  <a href="https://github.com/phuetz/code-buddy/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://github.com/phuetz/code-buddy/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI on main"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-BSL_1.1-feca57.svg?style=flat-square" alt="License: Business Source License 1.1"/></a>
</p>

[Français](README.fr.md) ·
[What Code Buddy is](#what-code-buddy-is) ·
[Install](#install) ·
[First run](#first-run) ·
[Opt-in](#opt-in) ·
[Not ready](#not-ready) ·
[License](#license) ·
[Documentation](#documentation)



<p>
  <a href="https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/assets/code-buddy-architecture.svg"><img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.0/docs/assets/code-buddy-architecture.svg" width="900" alt="Code Buddy 2 architecture: interfaces, agent runtime, tools, provider routing, and the engineering loop"/></a>
  <br/>
  <sub>The big picture: interfaces, the agentic runtime, tools and providers, and the loop that turns an idea into an improvement.</sub>
</p>

</div>

---

## Install

This source tree is **2.4.0**. The installer and `npm i -g` install the latest
published package. Check it with `npm view @phuetz/code-buddy version`; use the
source instructions below for a newer source tree.

On Linux or macOS, the installer can set up Code Buddy in one command:

```bash
curl -fsSL https://raw.githubusercontent.com/phuetz/code-buddy/main/install.sh | sh
```

Three commands (Node.js >= 22.23.4 required; Node.js 24 >= 24.22.1 recommended):

Windows supports native PowerShell 7 and cmd.exe; WSL is optional. These three
commands work in either shell. If PowerShell blocks `npm.ps1`, use `npm.cmd`
instead of changing your execution policy. See the [Windows shell examples](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/getting-started.md#windows-shells-powershell-7-and-cmdexe)
for provider variables and scripting.

```bash
npm i -g @phuetz/code-buddy
buddy login
buddy
```

The package is scoped; `code-buddy` alone is not published on npm. `buddy login`
uses a ChatGPT subscription (no API key, $0 marginal cost), then `buddy` starts chat.

`buddy login xai` signs in to xAI instead. To stay entirely local, skip it, start
[Ollama](https://ollama.com), and run `buddy onboard`. Either way `buddy doctor` tells you in one
line whether you are ready, and `buddy doctor --fix` can point a running Ollama at a suitable
installed model and say why it chose it.

The published package can lag this repository. To track the source instead:

```bash
git clone https://github.com/phuetz/code-buddy.git
cd code-buddy
npm ci
npm run build
node dist/cli-boot.js --version
```

Git is needed only for the source checkout. Run `node dist/cli-boot.js` from that
directory, or optionally run `npm link` to expose `buddy` globally (it writes
into npm's global prefix). For cache-only installation, use `npm ci --offline`;
an `ENOTCACHED` error means the cache is incomplete, so the build cannot proceed.
Dependency install scripts can download native binaries separately; the
[source-install workaround](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/install.md#ripgrep-download-blocked-during-npm-ci)
explains `--ignore-scripts` and its feature limits.
After installing with `--ignore-scripts`, run
`npm --workspace=@phuetz/companion-core run build` before `npm run build` or
`npm run typecheck`: the skipped workspace `prepare` normally builds its types.

If the `@vscode/ripgrep` install script receives a GitHub 403, see the
[source-install workaround](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/install.md#ripgrep-download-blocked-during-npm-ci).

The **Cowork** desktop app is **not in the npm package**: it installs only from a source checkout
(Node.js ≥ 22.23.4: `buddy install-gui`, then `buddy gui`) or from a Cowork AppImage built from those
sources. From the npm package, `buddy install-gui` stops with an error and installs nothing.
Details in [Getting started](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/getting-started.md#onboarding-the-cowork-gui-ollama-0).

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
buddy try                             # coding demo: completes FizzBuzz against provided failing tests
buddy try --use-api-key                # use OPENAI_API_KEY, ANTHROPIC_API_KEY or GROK_API_KEY (billed by provider)
buddy -p "explain the entry point"    # one-shot, headless — good for scripts and CI
buddy research "map this repository"  # direct in non-interactive mode; --wide (also implied by --json, --checkpoint, --resume) runs parallel workers
buddy cost --latency                  # measured per-model TTFT/TTFM, read-only
```

<p align="center">
  <img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.0/docs/assets/showcase-try.gif" alt="Earlier buddy try recording — a coding demo with independent verification" width="760"/>
</p>

### Parallel sub-agents and self-improvement

In a session, `/batch <goal>` splits independent work across multiplexed sub-agents; each unit is a
real bounded agent, not a bare completion. `CODEBUDDY_BATCH_CONCURRENCY` caps how many run at once
(default `1`).

`buddy improve status` reports the local self-improvement state. `buddy improve cycle|tools|skills`
is **propose-only** by default; to keep an empirically validated result you must opt in with
`CODEBUDDY_SELF_IMPROVE=true` *and* pass `--apply`. Without the variable, `--apply` refuses and
names it.

---

## What Code Buddy is

### One minute with Lisa · French presentation

[![Lisa introduces Code Buddy and its installation command](https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.0/assets/site/lisa/presentation.jpg)](https://youtu.be/2XgFHxBeI8Q)

[Watch on YouTube](https://youtu.be/2XgFHxBeI8Q) · [MP4 alternative](https://www.agile-up.com/code-buddy/lisa/presentation.mp4) · [French subtitles](https://github.com/phuetz/code-buddy/blob/v2.4.0/assets/site/lisa/presentation.fr.srt)

Lisa introduces the multi-AI hub, installation and optional perception components. Edited on September 13, 2026 from an existing September 10 master, with a synthetic voice and portrait, illustrative footage and French captions. Illustrations are not execution evidence. Voice and robotics require additional components beyond the npm package.

Code Buddy combines a terminal coding agent with cloud, gateway and local model routing,
query-selected tools, and the following interfaces. Optional services require their documented
configuration; enabling a feature does not replace its permission checks.

This checkout is **2.4.0**. See the [changelog](CHANGELOG.md) for what changed since 2.2.0. Historical release notes describe [2.3.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.3.0.md)
and [2.2.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.2.0.md).

- **A multi-AI fleet hub.** Peers running `buddy server` observe each other's events and call each
  other's models: one-shot `peer.chat`, multi-turn `peer.chat-session.*`, and `peer.tool.invoke`
  for remote **read-only** tools. That last one passes three ordered gates — an allowlist, a
  per-tool `fleetSafe` flag, and a workspace root that **fails closed** when unset, so a
  misconfigured peer cannot expose its disk. See [Fleet](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fleet-guide.md).

- **Cowork, a desktop GUI.** An Electron app with a visual workflow runner, a media library and a
  video studio. It is a separate package needing Node.js ≥ 22.23.4 — see [Cowork](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cowork.md).

- **Ten opt-in innovations.** Speculative writes validated in a ghost worktree before touching
  your files, per-turn time-travel sessions, falsifiable intent specs, pull-only knowledge-graph
  federation between peers, a capability self-benchmark, recoverable ("zoom-in") compaction,
  generative widgets, on-screen error watching, signed skill packages, and read-only multi-repo
  search. Index: [`docs/cb2/README.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cb2/README.md).

- **A self-improvement loop with four learnable surfaces.** The agent can propose *lessons*,
  *tools* it writes itself, *skills*, and *execution strategies* — and each proposal is
  **empirically gated**: applied to a snapshot, re-scored, and rolled back on regression or no
  gain. Authored tools face held-out cases hidden from the proposer, so a tool that hardcodes the
  visible answers is rejected. A strategy is a schema-checked JSON in which no field can disable a
  guard. The loop never edits the agent's own `src/` — that is a scanned invariant.

- **A council that learns which model to trust.** Several models answer under a
  falsifiable-output contract, a judge scores them, and a scoreboard records which model wins
  which kind of task. The judge abstains rather than guess.

- **A perception layer.** A Rust sense daemon (audio, vision, screen, UI focus, heartbeat) feeds
  events to the agent over a loopback-only bridge; speech, camera reactions and spoken reminders
  build on it. It stays silent until you turn it on.

<p align="center">
  <img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.0/buddy-sense/docs/architecture.svg" alt="Sense modules feed a thalamus that coalesces events and broadcasts them to a WebSocket bridge" width="720"/>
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

Read [activation conditions, source evidence and limitations](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/learning-mechanisms.md), or the [French overview](README.fr.md).

## Opt-in

Nothing in the table below is needed to chat with a local model. These switches
stay off until configured. Telemetry is off by default (`enabled: false`,
`level: none`). Sentry and OpenTelemetry start only after `/telemetry on`
and only if you set `SENTRY_DSN` or `OTEL_EXPORTER_OTLP_ENDPOINT`.
`DO_NOT_TRACK=1` disables collection even when the saved setting is on.
Use `/telemetry status` to inspect this and `/telemetry off` to turn it off.

| Switch | What it turns on |
| --- | --- |
| `CODEBUDDY_PROVIDER=ollama` | Force the local Ollama path (no API key). |
| `CODEBUDDY_MAX_CONTEXT` | Override the context window for every consumer, including the Ollama server itself. |
| `CODEBUDDY_SELF_IMPROVE=true` | Enable the learned-layer proposal path. `true` stays propose-only; keeping validated changes needs explicit application authorization. The separate `buddy evolve` path can edit code in isolated worktrees. See [contracts](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/learning-mechanisms.md). |
| `CODEBUDDY_SHADOW_WORKSPACE` | Validate proposed writes in a ghost worktree *before* touching your files. |
| `CODEBUDDY_TIMELINE` | Per-turn timeline; `buddy replay` inspects, restores or forks a session. |
| `CODEBUDDY_INTENTS` | Falsifiable versioned specs, so "done" stays re-provable later. |
| `CODEBUDDY_CONTEXT_ZOOM` | Compaction becomes recoverable — the agent can re-expand a summarised segment. |
| `CODEBUDDY_WORKSPACE` | Read-only search and read across several repositories. |
| `CODEBUDDY_SELF_BENCH` | Track capability over time and flag regressions. |
| `CODEBUDDY_CKG_SYNC` | Pull-only knowledge-graph sync between fleet peers (fail-closed on both sides). |
| `CODEBUDDY_COLLECTIVE_MEMORY` | Inject the shared cross-agent knowledge graph into context. |
| `CODEBUDDY_DIFF_REVIEW` | Review every proposed diff before it is applied; an unreviewable diff is rejected, not applied. |
| `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT` | Required for remote read-only tools between peers. Unset ⇒ every `peer.tool.invoke` fails closed. |
| `CODEBUDDY_SENSORY=true` | Perception and companion wiring on `buddy server`. |
| `CODEBUDDY_SENSORY_ERRORWATCH` | Offer help when an error appears on screen — debounced, capped, never acts on its own. |
| `CODEBUDDY_TTS_VOICE` | Spoken replies. Unset ⇒ the agent may hear, but stays silent. |
| `CODEBUDDY_INCLUDE_INTEROP_CONTEXT` | Also load interoperability context files (`CLAUDE.md`, `GEMINI.md`, `CONTEXT.md`, `INSTRUCTIONS.md`) into the system prompt. |
| `JWT_SECRET` | Required by the HTTP server in production. |
| `buddy --yolo` or `/yolo on` | Full autonomy with guardrails. Setting `YOLO_MODE=true` alone only warns; it does not arm it. |

Signed skill exchange, generative widgets, council-learned routing and kernel sandboxing have
their own gates, listed in [`docs/cb2/README.md`](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cb2/README.md) and
[Security](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/security.md).

---

## Not ready

Honest limits for a first-time visitor:

- **The npm release can lag this tree.** Releases use GitHub Actions trusted publication.
  Check `buddy --version`, the npm dist-tag and the corresponding Git tag when identifying a build.
- **CI runs Linux and Windows on pull requests.** macOS is added on pushes to `main` and `develop`.
  The matrix uses Node.js 22 and 24. A local pass or an earlier platform recipe does not replace the CI results of this version.
- **Node.js ≥ 22.23.4 is required by the CLI and installation checks** (`engines.node: >=22.23.4`); Node 24 (≥ 24.22.1) is
  recommended when working from source. The CI matrix targets Node 22 and 24.
  Optional SVG charts use `d3-node` and `jsdom`. With jsdom 31 the supported
  Node ranges for charts are 22.23.4 or later in 22.x, 24.15.0 or later in 24.x, and 26 or later.
- **Cowork** is a separate install from a source checkout or an AppImage (Node.js ≥ 22.23.4,
  `buddy install-gui`), not part of the three commands above nor of the npm package.
- **Film production** needs `ffmpeg`; without a local voice binary, scenes stay silent rather than
  getting a fake voice-over.
- **`buddy loop` needs a model that really calls tools.** A very small model can stall or give up
  without ever turning the test suite green.
- **Fleet** is two processes and a JWT, not one flag. Remote tools expose nothing until the
  workspace root is set.
- **Voice and robot paths** need extra local binaries (speech-to-text, text-to-speech, optionally
  a camera). They do not come from `npm install`.
- **`better-sqlite3` is native.** It is optional and degrades cleanly, but Cowork rebuilds it
  against Electron headers.

---

## Test suite

The suite is large and its count changes with the source revision. Run
`npm test -- tests/path/to/file.test.ts` for a focused check; see the CI result
for the commit you intend to use before treating the full suite as green.

## Part of a toolchain

<p align="center">
  <a href="https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/assets/infographic-ai-engineering-stack.webp"><img src="https://raw.githubusercontent.com/phuetz/code-buddy/refs/tags/v2.4.0/docs/assets/infographic-ai-engineering-stack.webp" width="900" alt="The AI engineering stack: Code Explorer understands the repository, lm-resizer protects the context budget, Code Buddy 2 acts with AI agents"/></a>
</p>

Code Buddy is the agent. Two sibling tools carry the context work around it: [lm-resizer](https://github.com/phuetz/lm-resizer) filters noisy command output before it reaches the model (Rust, Apache-2.0, `npm i @phuetz/lm-resizer`), and Code Explorer pre-indexes a repository into a queryable knowledge graph served over MCP (available as a service on private codebases — [agile-up.com](https://agile-up.com)). Understand, compress, act.

## License

Business Source License 1.1 — see [LICENSE](LICENSE). Self-host and personal / non-commercial use
are free; providing Code Buddy as a commercial service to third parties is not permitted. Converts
to Apache 2.0 on 2030-08-31. Bundled Python skills stay MIT (see their `SKILL.md`).

---

## Documentation

- **[Getting started](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/getting-started.md)** — first run, headless mode, sessions.
- **[Changelog](CHANGELOG.md)** — changes since 2.2.0 and earlier releases.
- **[Release notes 2.4.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.4.0.md)** — current release, upgrade checks first (French).
- **[Release notes 2.3.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.3.0.md)** — what changed, proofs and known limits (French).
- **[2.3.0 features and limits](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/whats-new-2.3.md)** — behavior and boundaries of the new features.
- **[Release notes 2.2.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.2.0.md)** — previous release and validation limits.
- **[Release notes 2.1.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.1.0.md)** — previous release.
- [Release notes 2.0.0](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/RELEASE-NOTES-2.0.0.md) — previous major release.
- [Install](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/install.md) — published npm, Docker/VPS, the one-command installer.
- [Commands](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/commands.md) · [Features](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/features.md) · [Security](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/security.md)
- [Cowork Desktop](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cowork.md) · [Fleet](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/fleet-guide.md) · [Code Buddy 2 features](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/cb2/README.md)
- [Honest comparison](https://github.com/phuetz/code-buddy/blob/v2.4.0/docs/honest-comparison.md) — where other agents are still ahead.

[Report a bug](https://github.com/phuetz/code-buddy/issues) ·
[Discuss](https://github.com/phuetz/code-buddy/discussions) ·
[Star on GitHub](https://github.com/phuetz/code-buddy)
