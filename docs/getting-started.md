# Getting Started

## Prerequisites

- **Node.js** 22.23.4 or higher (`engines.node: >=22.23.4`, required for both the CLI and the **Cowork** desktop GUI)
- **ripgrep** (recommended for faster search)
- **Docker** (optional, required for CodeAct/sandbox execution)
- **Git** (only for a source checkout; not required to install the npm package)

```bash
# macOS
brew install ripgrep

# Ubuntu/Debian
sudo apt-get install ripgrep

# Windows — ripgrep is optional (search is slower without it)
winget install BurntSushi.ripgrep.MSVC
# or, if Chocolatey is already installed:
choco install ripgrep
```

The one-command installer (`install.sh`) runs on Linux and macOS only. On
Windows, install natively with npm from PowerShell 7 / cmd.exe (Node.js 22.23.4 or
newer): `npm install -g @phuetz/code-buddy@latest`. WSL2 is optional. After installing
Node.js, open a new terminal and check `node --version` and `npm --version`.
If PowerShell blocks `npm.ps1`, use `npm.cmd` in place of `npm`; no execution-policy
change is needed.

## Installation

From source (requires Git; uses the checked-in dependency lockfile):

```bash
git clone https://github.com/phuetz/code-buddy.git
cd code-buddy
npm ci
npm run build
node dist/cli-boot.js --version
```

Run `node dist/cli-boot.js` from this directory, or optionally use `npm link`
to expose `buddy` globally. These commands work in PowerShell 7 and cmd.exe.

For the published stable package instead (no source checkout):

```bash
npm install -g @phuetz/code-buddy@latest
```

The package name is scoped; `code-buddy` without `@phuetz/` is not published.
The npm release can lag the source; check `buddy --version` after installation.
Native add-ons (better-sqlite3, sharp, node-pty, tree-sitter, usearch, …) are
optional dependencies. If one fails to compile, the matching feature falls back;
the CLI still starts. npm 11 warns about unreviewed install scripts but still runs
them by default; npm 12 blocks them with a warning by default. To enable
an add-on during a global install, allow it by name, for example:

```bash
npm install -g --allow-scripts=better-sqlite3,sharp,node-pty @phuetz/code-buddy@latest
```

Or execute the published version without a permanent install (`npx` can still
download packages into its cache, and the same version-lag note applies):

```bash
npx @phuetz/code-buddy@latest
```

If a source installation fails because `@vscode/ripgrep` receives HTTP 403
from GitHub, see the [system-ripgrep workaround](install.md#ripgrep-download-blocked-during-npm-ci).
Its `--ignore-scripts` option also skips native add-on installation. Follow the
full workaround, including `npm link` (or run `node dist/cli-boot.js` directly).

For an install from source, configure npm's `allowScripts` policy in the project's
`package.json` or `.npmrc`; the command-line `--allow-scripts` option is for
global installs and one-off execution. See the [npm 11 install policy](https://docs.npmjs.com/cli/v11/commands/npm-install/#strict-allow-scripts)
and [npm 12 install policy](https://docs.npmjs.com/cli/v12/commands/npm-install/#strict-allow-scripts).

For cache-only source installs, use `npm ci --offline`. `ENOTCACHED` means a
required cache entry is missing: stop there and obtain a complete cache before
building. npm's offline flag does not constrain dependency install scripts;
`npm ci --offline --ignore-scripts` also prevents those scripts from downloading
native binaries, with the feature limits described in the workaround above.
It also skips the workspace `prepare` script, so compile `companion-core`
explicitly before the root build or typecheck. From a checkout with a complete
cache, the sequence is:

```bash
npm ci --offline --ignore-scripts
npm --workspace=@phuetz/companion-core run build
npm run build
node dist/cli-boot.js --version
```

`npm link` writes into npm's global prefix; it is optional. After a successful build,
`node dist/cli-boot.js --version` works from the checkout without linking.

### Windows shells: PowerShell 7 and cmd.exe

Simple `buddy`, `node` and `npm` commands below work in both shells. Blocks
marked `bash` use Bash syntax when they contain `export`, `NAME=value command`,
`$(...)`, a trailing `\`, or Unix commands. Do not paste those constructs into
cmd.exe or PowerShell unchanged. `#` comments are also unsupported in cmd.exe;
copy only the command before the comment. `~/.codebuddy/` means the `.codebuddy` folder in
your user home; a path such as `/etc/codebuddy/mobile.env` is a Linux example,
so choose your own Windows file path and quote paths containing spaces.

| Operation | PowerShell 7 | cmd.exe |
| --- | --- | --- |
| Set a variable for this terminal | `$env:NAME = 'value'` | `set "NAME=value"` |
| Remove that variable | `Remove-Item Env:NAME` | `set "NAME="` |
| Discard stderr | `2>$null` | `2>NUL` |
| Continue a command | trailing backtick | trailing `^` |
| Read JSON | `ConvertFrom-Json` | save with `> result.json` (no built-in JSON parser) |

With Ollama running and a tool-capable model already installed, use the same
commands in PowerShell, cmd.exe or a Unix shell. No model name or file edit is needed.

```sh
buddy provider use ollama
buddy models list
buddy models roles
buddy -p "Explain README.md" --output-format text
```

`provider use ollama` keeps an installed choice or uses the same recommendation
as `buddy doctor --fix`. It never pulls a model. If the check fails, start Ollama
and check `ollama list` before retrying. You can also choose any installed name
with `buddy provider model <name>`. [Local model selection](providers.md#choosing-a-local-model)
covers the other servers and the warnings for unverified choices.

Plain `buddy doctor` can report "not ready" and exit with status 1 on a fresh
profile even when Ollama is reachable, because no model selection is saved yet.

If running directly from source, replace `buddy` with
`node "C:\path to\code-buddy\dist\cli-boot.js"`. `jq`, `openssl`, `qrencode`, Bash and Unix utilities
are not included with Windows or required for this first run. In PowerShell,
read headless JSON with `(buddy -p "Explain README.md" | ConvertFrom-Json).result`;
in cmd.exe, use `buddy -p "Explain README.md" > result.json`.

## Interactive terminal

`buddy --setup` needs input. If the input closes before the last answer, setup
exits with a nonzero status and saves nothing. For scripts, use `buddy provider use`.

The compact Ink interface shows the active provider/model, edit permissions and a multiline draft. It stays editable while the agent works: pressing Enter during a reply queues the next message; starting that queued turn preserves your newer draft.

- **Enter:** send, or queue while working.
- **Ctrl+J:** insert a newline (Shift+Enter also works in terminals that distinguish it).
- **Up/Down:** history on a single-line prompt, cursor navigation within a multiline draft.
- **Ctrl+A / Ctrl+E:** start/end of the draft; **Ctrl+U:** clear before the cursor.
- **Esc:** cancel the current operation; **Ctrl+C:** quit.
- **/** opens command suggestions; **@** completes file references; **Shift+Tab** changes edit permissions.

Starting `buddy` in your home directory or a drive root no longer runs deep cartography or starts background semantic indexing over your personal files. Open a project directory to enable project profiling. A ChatGPT subscription uses its Codex model family; stale API-only defaults such as GPT-4o are ignored in favor of the detected subscription default.

## First Run — free, once a provider answers

You do **not** need an API key, and you do **not** need to edit any environment
variable. `buddy try` is a real coding-agent smoke test: before running it, you
need either a ChatGPT OAuth login or a reachable Ollama model. If neither is
available, it exits quickly with the setup commands instead of pretending to
run an offline AI demo.

With `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GROK_API_KEY`, use
`buddy try --use-api-key` explicitly; provider usage may be billed.

```bash
buddy login          # ChatGPT subscription, no API key (opens a browser)
buddy try            # ← after login: a real coding demo; duration depends on the model.
                     #    Completes FizzBuzz against provided failing tests, then verifies it.

buddy onboard        # Interactive guided setup. If a free provider is detected,
                     #    it offers the quick path; on a blank machine, choose a provider.
                     #    Writes the config for you (no env var to type).
buddy try            # prove the configured provider works

buddy                # Start chatting once a provider is configured.
buddy --prompt "analyze the codebase structure"   # one-shot / headless (JSON on stdout)
buddy --prompt "analyze the codebase structure" --output-format text   # plain answer only
```

On the first interactive launch, `buddy` offers local setup automatically when
Ollama is already available. The coding demo starts with an unfinished function
and real failing tests. The agent completes the function and runs the tests;
Code Buddy then independently checks 30 outputs and that test cases executed.

`buddy login` needs an interactive terminal and a browser. If the browser does
not open automatically, copy the complete URL printed in the terminal into its
address bar and keep the terminal open until sign-in finishes. The link expires
when the login attempt ends (after five minutes). `--no-browser` does not start
the sign-in at all and exits with an explanation; there is no device-code mode
for ChatGPT. Without a display, use a local model instead (`buddy onboard`).

`buddy try` is a real coding demo, not a timer: there is no fixed cutoff. A small
or cold local model can take several minutes. The model must be able to **call tools**
(edit files, run commands): use a `qwen3` tag such as `qwen3:8b`, `devstral`, or
`qwen2.5-coder:14b` and above. `qwen2.5:7b`, `qwen2.5-coder:7b` and `llama3` 8B can
chat, but Code Buddy treats them as chat-only, so `buddy try` cannot go green with them.

`buddy onboard` also needs a terminal because it asks questions. In a pipe or CI
job, configure provider environment variables and use `buddy doctor` for a
non-interactive check. Without a configured provider, `buddy doctor` can report
zero errors but still exit with status 1 because chatting is not ready.

### The two $0 paths in detail

- **Local & private (Ollama).** Install [Ollama](https://ollama.com), then run
  `buddy onboard` — it detects the running server, offers to pull `qwen3:8b` (a
  small model that can call tools) if you have none, and saves the choice.
  Nothing leaves your machine. If you already ran `buddy login`, the ChatGPT login
  wins over `OLLAMA_HOST` in the terminal: set `CODEBUDDY_PROVIDER=ollama` to force
  the local model.
- **ChatGPT subscription.** `buddy login` reuses your existing ChatGPT plan
  through the Codex backend at **$0 marginal cost** — no key, no billing setup.

> Stuck? `buddy doctor` prints a ready / not-ready verdict first, then the checks.
> **`buddy doctor --fix`** points a running Ollama at a suitable model **already
> installed** and saves that choice; only when Ollama has no model at all does it
> pull `qwen3:8b`. It does not install Ollama itself.

### Advanced: bring your own API key

Code Buddy auto-detects a provider from API-key environment variables when one
is set — any of `GROK_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GOOGLE_API_KEY`, `MISTRAL_API_KEY`, etc. This is entirely optional; the free
paths above need none of them.

```bash
export GROK_API_KEY=your_api_key   # optional — only if you prefer a paid API
buddy
buddy --yolo                       # full autonomy (see Special Modes)
```

## Commands to start with (everything else is optional)

`buddy --help` shows the core commands; `buddy --help-all` lists every command
and advanced option. The configuration has many optional variables.
**Ignore almost all of it to start.** These are the ones a new
user needs; the rest (companion/voice, film, robot, fleet, self-improvement, …)
are opt-in and stay out of your way until you go looking for them.

| Command | What it does |
| ---------------------- | ------------------------------------------------------------ |
| `buddy try` | Proof the configured free provider works through a real coding demo. |
| `buddy onboard` | Interactive setup; uses a detected free path or asks you to choose one. |
| `buddy login` | Sign in with a ChatGPT subscription ($0, no API key). |
| `buddy` | Start an interactive session. |
| `buddy -p "…"` | One-shot / headless (great for scripts and CI). |
| `buddy doctor [--fix]` | Am I ready? Auto-fix the fixable. |
| `buddy doctor --json --offline` | Stable JSON report with no network call (no live key check, no OAuth refresh, no local probe) plus the Integrations section: LM Resizer protocol, Code Explorer freshness, MCP config, resource catalog, skills. `--integrations` adds that section to the text output. |
| `buddy triage [--json] [--out <dir>]` | Listed in `buddy --help-all`. Local support bundle: offline doctor (no child process), versions, recent failed runs, a bounded masked log tail and config **key names** only, plus a prompt ≤ 8 KiB. Written 0600 in a fresh 0700 directory (default `~/.codebuddy/triage/`). Nothing is sent and no agent is started; a section the secret scanner still flags is withheld, and nothing is written if the scan fails. Review `prompt.md`, then run the printed command yourself. |
| `buddy --continue` | Resume your last session. |
| `buddy --init` | Drop a `.codebuddy/` + `AGENTS.md` into the current repo. |

Nothing above needs an environment variable. `buddy try` still needs a ChatGPT
login or a reachable local model; everything advanced is gated behind
its own opt-in flag, so the defaults stay small and predictable.

## Built-in Utilities & Migration

Code Buddy includes standalone CLI utilities for cost tracking, changelog generation, project onboarding, and configuration migration:

| Command             | Description                                                                                                                    | Main Options                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `buddy cost`        | Read-only cost/token dashboard, or measured per-model TTFT/TTFM percentiles with `--latency`                                    | `--by <model\|provider\|day>`, `--since <7d\|YYYY-MM-DD>`, `--last`, `--session <id>`, `--latency`, `--json` |
| `buddy changelog`   | Generate structured release notes from Conventional Commits in Git history                                                     | `--since <tag\|YYYY-MM-DD\|ref>`, `--to <ref>`, `--out <file.md>`, `--json`                     |
| `buddy import`      | Import project rules and MCP servers from Cursor, Cline, Copilot, or Claude Code into `CODEBUDDY.md` and `.codebuddy/mcp.json` | `--from <path>`, `--dry-run`                                                                    |
| `buddy explain`     | One-shot repository explanation report (conventions, hotspots, risks) as Markdown or self-contained HTML | `--out <f.md\|.html>`, `--depth <quick\|deep>`, `--html` |
| `buddy dev explain` | Summarise repository conventions, architecture, critical paths, and workflows from a fresh repo profile                        | `buddy dev explain`                                                                             |

Run `buddy changelog` in a Git checkout. Outside a checkout it exits with
“This directory is not a Git repository” followed by the directory path.
For local installation npm pack creates an archive without the `.git` directory.

## In-Chat Context & Code Intelligence: @file Mentions and LSP Tools

### Explicit `@file` Mentions

In interactive chat, mention files using `@path/to/file` (with fuzzy autocomplete and keyboard navigation):

- **Project containment:** Absolute paths, symlinks escaping the project root, and path traversals (`..`) fail closed and are never sent to the model.
- **Safety caps:** Binary files and files exceeding 100 KB are rejected.
- **Ephemeral context:** Resolved file content is injected ephemerally into the turn prompt and does not permanently inflate conversation history.

### Read-Only LSP Navigation Tools

Code Buddy connects to configured language servers to expose 5 read-only semantic navigation tools:

- `lsp_definition` — Resolve semantic definitions for a symbol or 1-based line:column.
- `lsp_references` — Find usages and callers across the codebase.
- `lsp_hover` — Return type signatures and documentation for a symbol or position.
- `lsp_symbols` — Return document outline (classes, functions, methods, variables).
- `lsp_diagnostics` — Return compiler/typechecker diagnostics, errors, and warnings for a file.

## Onboarding the Cowork GUI (Ollama, $0)

Code Buddy also has a desktop GUI — **Cowork**. It installs **only from a source
checkout** of the repository (or from a Cowork AppImage built from it): the npm
package carries no `cowork/` folder, and `buddy install-gui` run from an npm
installation stops with an error and a non-zero exit code. From a checkout,
`buddy install-gui` installs Cowork's dependencies, checks the Electron
executable, rebuilds `better-sqlite3` and runs `npm run build:vite`; any failed
step stops it without the success line. On Linux, do **not** run the
full packager (`npm run build:gui` / `cowork`'s `npm run build`): that path
downloads standalone Node/Python runtimes and electron-builder installers.
Follow [`cowork/DEV-LINUX.md`](../cowork/DEV-LINUX.md) (`npm run build:vite` in
`cowork/`, then `buddy gui`). That script raises Node's heap limit; calling
Vite directly can stop with `JavaScript heap out of memory`. Plan for about
6 GB of free RAM. On first launch a guided
wizard takes you from zero to your first chat. Here is the full journey against a **local Ollama**
model — no API key, $0. (The captures used `qwen2.5:7b-instruct`, which is fine for
chat; for coding tasks pick a model that can call tools, such as a `qwen3` tag.) _(Screenshots are real captures from the
Electron app, generated by `cowork/e2e/onboarding-ollama-screens.spec.ts`.)_

1. **Welcome.** Pick your language and **Quick start** (that is the path that opens the
   provider step next). _Full control_ jumps to the workspace step; _Configure later_ skips setup.

   ![Onboarding — welcome](assets/onboarding/01-welcome.png)

2. **Connect an AI provider.** Choose a brain — _Code Buddy brain_ (your signed-in ChatGPT/Codex
   backend), _Local runtimes_ (opens Settings → API on **Ollama**, then pick a local model such as
   `qwen3:4b-instruct`), or a _Custom endpoint_. Use **Test connection**, then **Save this choice**.
   The wizard stays open after the save so you can still pick a workspace.

   ![Onboarding — connect a provider](assets/onboarding/02-provider.png)

3. **Pick a workspace.** Click **Choose a folder…** (native directory dialog — needs a graphical
   session). Agents can only write inside this folder. Skipping it leaves the Electron
   `default_working_dir`, and the first file-write is rejected as outside the workspace.

   ![Onboarding — workspace](assets/onboarding/03-workspace.png)

4. **Capabilities.** Opt into the companion features you want (voice, camera, notifications, channels).

   ![Onboarding — capabilities](assets/onboarding/04-capabilities.png)

5. **Ready.** Setup is kept separate from your real sessions, so Buddy can introduce itself and
   propose the next useful action.

   ![Onboarding — ready](assets/onboarding/05-ready.png)

6. **First prompt.** Type a request in the welcome composer.

   ![Onboarding — first prompt](assets/onboarding/06-first-prompt.png)

7. **First response — real, local, $0.** The reply streams back from the model you saved, running
   on local Ollama (in this capture `qwen2.5:7b-instruct`: 33 output tokens, ~6 s, cost **$0.0000**).
   For coding tasks that edit files, the model must be able to call tools: a `qwen3` tag, or
   `qwen2.5-coder:14b` and above. `qwen2.5:7b` and `qwen2.5-coder:7b` can chat, but they cannot edit files.

   ![Onboarding — first response](assets/onboarding/07-first-response.png)

> The CLI has the same guided flow: run `buddy onboard`. For an API key it calls the provider's
> `/models` endpoint before saving the key. For Ollama it uses the local server's model list and
> does not ask for a key; it downloads a model only if you accept the pull question
> (see **First Run** above).

## Headless Mode (CI / Scripting)

`buddy -p` prints a JSON object on stdout by default; add `--output-format text`
for the plain answer. Command-line `--api-key` and `--base-url` overrides apply only to the current
launch. Use `--save-settings` explicitly to store them for future launches, the key
and its address together or neither;
`buddy onboard` remains the guided way to configure a provider. A model Code Buddy
treats as chat-only (qwen2.5 under 14B) gets no tools: the run warns on stderr.

```bash
# Single prompt, JSON output to stdout
buddy -p "create a hello world Express app" --output-format json > result.json

# Pipe into other tools
buddy -p "explain this code" --output-format json 2>/dev/null | jq '.result'

# Opt in to live tool events and a final summary as newline-delimited JSON
CODEBUDDY_HEADLESS_LIVE_EVENTS=true buddy -p "inspect the project" --output-format stream-json

# CI with full autonomy
buddy -p "run tests and fix failures" \
  --dangerously-skip-permissions \
  --output-format json \
  --max-tool-rounds 30

# Let a headless run edit files without prompts
buddy -p "fix lint errors" --permission-mode acceptEdits --output-format text

# Write only the final assistant message to a file (atomic write)
buddy -p "summarize the README" -o result.txt

# Validate the final response against a JSON Schema; exits 1 if it doesn't match
buddy -p "Return an object matching schema.json" --output-schema schema.json
```

The multiline, `jq` and `/dev/null` recipes above use Bash. Use the Windows shell
examples above, or put a complete command on one line. Headless mode exits after
completion; Windows `timeout.exe` pauses a shell and does not limit a child
process's runtime (unlike GNU `timeout`).

Create your own `schema.json` before using the schema-validation example.

For a headless model turn with `CODEBUDDY_HEADLESS_LIVE_EVENTS=true`, `stream-json` emits `start`,
`tool_use` and `tool_result` events as work proceeds, followed by one `summary`
after final-response validation. Tool events carry `tool_call_id` when the
provider supplied an ID. The same ID can recur in a later provider response.
This mode sends the final answer in `summary.result` and omits text tokens.
An interrupted run or a failed output validation can end without a `summary`.
Check the exit code and require a terminal `summary` before accepting the final
answer. With the variable absent, `stream-json` retains its historical buffered
message format. Other output formats and headless slash commands keep their
existing output contracts.

`-o`/`--output-last-message <file>` writes the agent's last text response
directly and atomically to a file — handy when you only want the answer, not
the full JSON envelope. `--output-schema <file>` takes a path to a JSON
Schema file and validates the final response against it before exiting; a
non-conforming response makes the process exit with code `1` instead of
silently returning bad output. Combine with `--permission-mode dontAsk` to
run a real task (file writes, `bash`) without interactive confirmation
prompts in a script or CI job. `--auto-approve` is not enough for file edits
in headless mode: the editor asks for an approval bound to that exact edit,
the run refuses it and still exits `0`. Use `--permission-mode acceptEdits`
or `dontAsk` instead.

## Session Management

```bash
# List recent saved sessions
buddy session list
buddy session list --limit 25

# Search saved sessions by content
buddy session search "database migration"

# Resume by the id printed by `buddy session list`. A unique prefix works;
# a prefix shared by several sessions is refused and the candidates are listed.
buddy session resume abc123

# Resume the most recent session
buddy session last

# Continue the most recent session
buddy --continue

# Same rule: full id or unique prefix
buddy --resume abc123

# Legacy flag form for scripts
buddy --search-sessions "database migration"

# Set a cost limit for the session
buddy --max-price 5.00
```

The `buddy session` command group is the operator-friendly surface for
finding and resuming work, while `--continue`, `--resume`, and
`--search-sessions` remain available for scripts. Session search uses
the local SQLite FTS index when available and falls back to JSON session
files. Results include parent lineage and a compact matching snippet so
you can decide what to resume without opening every session.

### Choose a working profile

Keep a separate profile and project checkout on each machine. Do not share a
live `.codebuddy/` directory, conversation journal or story files across
machines on a NAS. Two Linux hosts can report the same PID namespace number.
One host may then mistake a running writer on the other for a dead process
and take over its journal or story.

Export `CODEBUDDY_HOME` from your shell before starting Code Buddy. The launch
environment selects the profile. The `.env` of a project you approved with
`buddy trust` can still supply ordinary application settings. The CLI resolves a relative profile path from its launch
directory, even when you pass `--directory`. The profile stores CLI sessions,
peer sessions, interaction logs, checkpoints and Code Buddy's ChatGPT
credentials. The user TOML keeps
its existing location at `$CODEBUDDY_HOME/.codebuddy/config.toml`, with
`CODEBUDDY_CONFIG` taking precedence.

Agent tools (file reads and writes, shell paths, archives, `--add-dir`) refuse
the private stores of the selected profile: `sessions/`, `peer-sessions/`,
`fleet/`, `ruche/`, `.codebuddy/tls/`, `codebuddy.db` and its journal files,
the Code Buddy credential files (`codex-auth.json`, `xai-auth.json`,
`gemini-auth.json`, `nous_auth.json`, `mcp-tokens.json`) and `vision.env`,
`lisa.env`. The rest of the profile directory follows the ordinary rules, so a
profile may be your HOME above your projects without blocking project files
such as `src/auth.ts`. Interaction logs and checkpoints are not in this list.
If the profile is a project directory, the
entries of that list at the project root are treated as private, and the
shell is closed when Git tracks one of them. Prefer a dedicated directory.

If you already used a separate profile with an older release, your existing
Code Buddy credentials and sessions may be in `~/.codebuddy`. To connect the
selected profile, run `buddy login chatgpt` with that profile selected. Code
Buddy keeps the older files in their original location. Start Code Buddy with
`CODEBUDDY_HOME` unset to use its default credentials and to find and resume
those older sessions. Borrowing credentials from the Codex CLI remains a
read-only feature of the default profile.

## Typical Workflow

```bash
# 1. First-time setup
buddy onboard                # Interactive wizard. No API key needed for ChatGPT or Ollama.
buddy doctor                 # Ready or not, then the failing checks
buddy --setup                # Only if you want to paste an API key for a metered provider
buddy --init                 # Scaffold .codebuddy/ + AGENTS.md in current project

# 2. Start coding
buddy                        # Launch interactive chat
buddy --vim                  # Launch with Vim keybindings

# 3. Describe what you want in natural language
> "Create a Node.js project with Express and Prisma"
> "Add Google OAuth authentication"
> "Write tests for the auth module"
> "Fix the typecheck errors"
> "Commit everything"

# 4. Advanced modes
buddy --model gemini-2.5-flash  # Switch AI model
buddy --system-prompt architect # Use architect system prompt
buddy server --port 3000        # Expose the REST API + the WebSocket `/ws` on that ONE port
```

To use the local dashboard with authentication enabled, start the server with
the Bash command `CODEBUDDY_DASHBOARD_LOGIN=true buddy server --host 127.0.0.1`.
In PowerShell, set `$env:CODEBUDDY_DASHBOARD_LOGIN = 'true'` first; in cmd.exe,
use `set "CODEBUDDY_DASHBOARD_LOGIN=true"`, then run
`buddy server --host 127.0.0.1`. Open the
one-time dashboard login link printed in that terminal on the same machine.
The link expires after five minutes and can be used once; restart the server
for a new link. The browser session expires after 30 minutes or on server
restart. Treat the link as a credential. This option is inactive for other bind
addresses and does not change JWT authentication for API clients.

To access sessions from that dashboard, also set `CODEBUDDY_OWNER_USER_ID` to
the intended local owner's identity. The cookie authenticates the operator;
it does not bypass session ownership. Without an explicit owner, session API
requests return 401. With an owner, sessions belonging to other users remain
hidden unless they explicitly authorize that identity.

Code Buddy autonomously reads files, writes code, runs commands, and fixes errors -- typically 5-15 tool calls per task (up to 50, or 400 in YOLO mode). After each edit, it can auto-commit (Aider-style), run linters, and execute tests automatically.

For a ChatGPT-subscription-backed companion flow, run `buddy login`, then
`buddy companion setup`, then switch to `/persona use companion` in chat. In
Cowork, use the mic button or the titlebar voice overlay and enable voice output.
Starting a new recording now interrupts any assistant voice playback first, so
you can cut in naturally when Buddy is speaking; the interruption is also
recorded in the companion safety ledger when it actually affects the dialogue.
For visual context, say or type a request such as "Buddy, regarde ceci" and use
`/companion camera snapshot` or the `camera_snapshot` tool to capture a local frame.
Successful snapshots append a `vision` percept to
`.codebuddy/companion/percepts.jsonl`, which is the local sensory journal future
Cowork panels and companion loops can reuse. Cowork also has a Buddy companion
titlebar panel that shows readiness, recent percepts, self-state recording, and
explicit camera snapshots for the active project. Use `buddy companion evaluate`
or the panel's self-evaluation button to let Buddy score its own readiness and
write concrete `suggestion` percepts for the next improvements it should pursue.
Use `buddy companion radar` or the panel's radar button when you want Buddy to
compare itself against Hermes-style learning loops, OpenClaw-style always-on
integrations, Lisa-style senses/workflows, and UNI-style real-time companion UX.
Use `buddy companion impulses` or the panel's impulses button when you want a
short proactive check-in from Buddy. It summarizes readiness, stale senses,
mission pressure, and safety events into a prioritized next move, and can record
those impulses as `suggestion` percepts for the self-improvement loop.
Then run `buddy companion missions sync` to persist those gaps as a P0/P1/P2
mission board in `.codebuddy/companion/missions.json`; Cowork can display the
same board, mark missions started or done, and run the next mission. `buddy
companion missions run-next` selects the current or highest-priority open
mission, marks it in progress, and writes a workspace-local brief under
`.codebuddy/companion/mission-runs/` with safety notes plus verification steps.
Camera snapshots and mission transitions also append to
`.codebuddy/companion/safety-ledger.jsonl`; inspect it with `buddy companion
safety recent` or from the Cowork companion panel.
The companion identity is still bounded by the normal safety and verification
rules; it makes Buddy more present and conversational without pretending to be
literally conscious.

## Auto-memory

When `memoryEnabled` is on (default), the agent **proactively persists** facts it learns about you and your project to `.codebuddy/CODEBUDDY_MEMORY.md` (project-scoped) and `~/.codebuddy/memory.md` (user-scoped, all projects). No `/memory remember` typing required — the LLM is instructed to call the `remember` tool whenever it learns something non-obvious.

Examples of what gets auto-persisted:
- "User prefers single quotes in JS"
- "This project uses Vitest, not Jest"
- "Build with `npm run build:gui` for the Electron app"
- Architectural decisions, gotchas, conventions you reveal in conversation

To inspect what's been persisted:
```
> /memory recent              # Last 10 entries with relative timestamps
> /memory recent 5 user       # Top 5 entries scoped to user-level
> /memory forget <key>        # Remove an entry (when noise creeps in)
> /status                     # See counts + last update at-a-glance
```

Same UX pattern as Claude Code's auto-managed `MEMORY.md`. The agent re-reads these files into the system prompt at the start of every session, so what it learned yesterday stays available today. Edit the markdown by hand any time — Code Buddy parses it on next launch.

<a id="fleet"></a>

## Talking to other Code Buddy instances (Fleet)

Code Buddy can connect to other Code Buddy instances over your network so multiple agents can share events live and invoke each other's LLMs. This is the **Fleet Hub**. Skip it until `buddy try` has exited 0.

### Quickstart

A fleet peer is a second `buddy server` process plus a shared secret. `--no-auth`
does not enable `peer.chat`.

On the instance that should be observed and called:

The Bash blocks below use `openssl` and shell-specific variable syntax. A Windows PowerShell equivalent
uses Node's built-in crypto module (keep this terminal's secret private and use
the same value when minting tokens):

```powershell
$env:JWT_SECRET = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
buddy server --port 3000 --host 127.0.0.1
```

```bash
export JWT_SECRET="$(openssl rand -hex 32)"
# Keep this value: without JWT_SECRET the server picks a new random secret on every start,
# and every token minted before the restart stops working.
buddy server --port 3000 --host 127.0.0.1   # REST + the fleet WebSocket on /ws (use your LAN/VPN address for another machine)
```

Mint a token with the **same** `JWT_SECRET`. `buddy fleet token` adds
`fleet:listen` and `peer:invoke` to the default `user` scopes; `buddy token`
keeps the four basic scopes. Use `--scopes` only when you need a custom set:
```bash
JWT_SECRET="<the same secret>" buddy fleet token --user demo --ttl 24h
```

On the instance that connects:
```bash
buddy
> /fleet listen ws://127.0.0.1:3000/ws --jwt <that-token> --name local
```

The `/ws` path is required: the client opens the URL exactly as typed.
`cb_sk_...` API keys are held only in the server's memory; no command creates a
durable one, and the server never reads `CODEBUDDY_FLEET_API_KEY` (that variable
only sets what the client sends). Use the JWT above.

You're now streaming the peer's `fleet:agent:tool_started`, `fleet:workflow:event`, `fleet:session:message` events live in your own session.

To send a message to the peer (and have it route to its LLM):
```
> /fleet send local peer.chat {"prompt":"hello, can you analyze this file?"}
```

For a longer conversation, open a multi-turn chat session with an
operating posture:
```
> /fleet chat start local --profile review
> /fleet chat say audit the dispatch flow before we change it
> /fleet status --with-sessions
```

Without `--provider`, the peer uses its configured backend. To pin a
different backend with `--provider`, first configure and verify that
backend on the peer; an unavailable provider will not silently switch.

Inspect connection state:
```
> /fleet status               # Current peer URL, connection state, recent events
> /fleet stop                 # Disconnect cleanly
```

From a shell, inspect the same operating postures before you route:
```bash
buddy fleet profiles
buddy fleet policy review bash
```

### Calling the OpenAI-compatible REST API (curl, local, $0)

`buddy server` also exposes an OpenAI-compatible `/v1/chat/completions`
route. In production it requires a `JWT_SECRET` and a signed bearer token
(see [Security](security.md)).

You can mint a signed bearer token with `buddy token`, or use `buddy fleet token`
when the default token also needs `fleet:listen` and `peer:invoke`:

```bash
# Mint a token for local or peer use (prints JWT, expiry, PWA open URL)
JWT_SECRET="your-secret" buddy token --user demo --url http://127.0.0.1:3000

# Or using the fleet subcommand:
JWT_SECRET="your-secret" buddy fleet token --user demo --ttl 24h
```

### Open the PWA on the phone in one command

With `CODEBUDDY_MOBILE_PWA=true` on the server, `buddy token` prints an
open URL `<base>/__codebuddy__/mobile/#token=<jwt>`. Opening that link on
the phone stores the JWT, clears the hash, and connects — no copy-paste.

```bash
# Show the URL + an ANSI QR (needs `qrencode`)
buddy token --env /etc/codebuddy/mobile.env --url https://your-host.example:3000 --qr

# Or send the open URL to your phone as a Telegram DM (expiry warning included)
buddy token --env /etc/codebuddy/mobile.env --url https://your-host.example:3000 --telegram
```

`--telegram` requires `CODEBUDDY_SENSORY_ALERT_TOKEN` and
`CODEBUDDY_SENSORY_ALERT_CHAT`. Scripts should use `--json` and read `.token`
/ `.url`. The signing secret is never printed.

For a quick local check against your own
machine, start the server with `--no-auth` and bind it to loopback so it
never leaves your machine:

```bash
buddy server --port 3721 --host 127.0.0.1 --no-auth

curl -s http://127.0.0.1:3721/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3:4b-instruct","messages":[{"role":"user","content":"say hi"}]}'
```

The `curl` request above uses Bash quoting. In a second PowerShell terminal,
after starting that same loopback server, use the built-in HTTP client:

```powershell
$body = @{ model = 'qwen3:4b-instruct'; messages = @(@{ role = 'user'; content = 'say hi' }) }
Invoke-RestMethod -Uri 'http://127.0.0.1:3721/v1/chat/completions' -Method Post -ContentType 'application/json' -Body ($body | ConvertTo-Json -Depth 4)
```

Use an installed model's exact name. `curl.exe` is a separate Windows executable;
`curl` can be a PowerShell alias in older shells. Stop the server with Ctrl+C in
its terminal when finished.

`--no-auth` is explicitly loopback-only — the server logs a warning if you
combine it with a non-loopback `--host`. Drop `--no-auth` and set
`JWT_SECRET` once you want the same endpoint reachable from another machine
on your network (Fleet / A2A use cases above).

### Two stated objectives

The fleet hub serves two complementary goals (per the design doc):
1. **Real-time inter-AI collaboration** — multiple Claudes / Geminis observing the same project, exchanging messages
2. **Pilot local LLMs from any peer** — Ollama on one node, prompted from another (free coding/reasoning over your Tailscale network)

### Local swarm (no peers needed)

If you don't want to set up multiple peers but want the team-lead pattern, use the local Multi-Agent System:
```
> /swarm refactor the auth module to use JWT with PKCE
```
This auto-enables `MultiAgentSystem`, decomposes the task, and submits specialized workers (orchestrator, coder, reviewer, tester) through bounded thread delegation. The scheduler defaults to one active worker; set `CODEBUDDY_SWARM_CONCURRENCY` explicitly when the provider can sustain more. Every worker stream is tagged `[swarm:<agent>:<kind>]`. Headless `buddy -p "/swarm …"` waits for the workflow report. In the TUI, track with `/swarm status`, stop with `/swarm stop`. Local Ollama works via `CODEBUDDY_PROVIDER=ollama` (no `GROK_API_KEY`).

### Parallel batch (`/batch`)

For independent work units, use `/batch <goal>`. It multiplexes separate
`ThreadDelegate` sub-agents; `CODEBUDDY_BATCH_CONCURRENCY` caps concurrent
sub-agents and defaults to `1`.

### Self-improvement (`buddy improve`)

`buddy improve status` shows coverage and autonomy. The `cycle`, `tools`,
`skills`, and `loop` subcommands are `propose-only` by default. Set
`CODEBUDDY_SELF_IMPROVE=true` (or `auto-apply`) and add `--apply` only when you
want to keep an empirically validated improvement.

For a persistent lead-managed task list, `/team` uses the same transport:
```
> /team start ship the toy feature
> /team add coder builder
> /team task implement the assigned change
> /team assign <task-id> <member-id>
> /team run all
```
Each member gets an independent full agent. Tasks for the same member remain FIFO; a member failure is reported without terminating its siblings. `/team stop` cancels active children before dissolving the team. Its scheduler also defaults to one active worker and accepts `CODEBUDDY_TEAM_CONCURRENCY` as an explicit override.

### Full guide

See [`docs/fleet-guide.md`](fleet-guide.md) for: provider auto-detection (two different orders: CLI vs server), all peer-rpc methods, env vars (`CODEBUDDY_FLEET_*`), security model, hub-vs-spoke topology, and the V1.x roadmap. Its lab narrative and phase numbers are project history, not install steps.

See the [application validation guide](application-validation-guide.md) for verification steps.

## Troubleshooting

### "API key required" or "401 Unauthorized" at startup
Most providers need an env var **and** the matching base URL. Common pairs:
- Grok / xAI: `export GROK_API_KEY=...` (default base URL works)
- Anthropic: `export ANTHROPIC_API_KEY=...`
- Google Gemini: `export GOOGLE_API_KEY=...` or `GEMINI_API_KEY=...`
- OpenAI: `export OPENAI_API_KEY=...`
- Ollama (local): no key needed. Install from https://ollama.com, then
  `ollama pull qwen3:8b`, `export OLLAMA_HOST=http://127.0.0.1:11434`,
  `export CODEBUDDY_PROVIDER=ollama` (needed if you ever ran `buddy login`), and
  `buddy doctor --fix`. Avoid `llama3` 8B and `qwen2.5` under 14B for coding: Code
  Buddy treats them as chat-only (no tool calls).

Run `buddy doctor` to verify which keys are detected. Check the active provider mid-session with `/status`.

### "Cannot find module" or ESM import errors
Code Buddy is ESM-only. From source, ensure Node.js ≥ 22.23.4, run `npm ci`, then
`npm run build` in the project root. Imports of `.ts` files need a `.js` extension
at the import site (the build handles this for you).

### Slow startup (> 5s) or noticeable cold-start cost
Set `PERF_TIMING=true` to see which lazy-loaded modules dominate startup. Most heavy features (voice, browser automation, desktop) are loaded on demand when first invoked; startup time varies by machine and installation.

On PowerShell, use `$env:PERF_TIMING = 'true'`; on cmd.exe, use
`set "PERF_TIMING=true"`. The same shell rules apply to API-key variables and
`CODEBUDDY_STREAM_RETRY` below; `export` is Bash syntax.

### "Lock file exists" / stale session
```bash
buddy doctor --fix          # Auto-removes stale lock files in .codebuddy/
```

### Permission prompts on every tool call
Switch to a more autonomous mode:
```bash
buddy --permission-mode acceptEdits   # Auto-approve safe edits
buddy --yolo                          # Full autonomy (use with care, $100 cap)
```
Or use `/yolo on` mid-session.

### Memory not persisting across sessions
`.codebuddy/CODEBUDDY_MEMORY.md` appears in your project only once a memory has been saved (`/memory remember <key> <value>`, or the agent's `remember` tool); `buddy --init` does not create it. Run `/memory recent` to inspect what the current session has persisted. If `/memory recent` shows "never", make sure `memoryEnabled` is on in your config (default).

### Fleet: "AUTH_FAILED" or "Invalid credentials" when connecting to a peer
1. The URL must end with `/ws` (`ws://host:3000/ws`).
2. Both sides must use the same `JWT_SECRET`, exported before `buddy server` and
   before `buddy fleet token`. Without it the server uses a random secret that
   changes on every restart.
3. Pass the token with `/fleet listen <url> --jwt <token>` (or
   `CODEBUDDY_FLEET_TOKEN`). `/fleet listen` needs the `fleet:listen` scope, and
   `/fleet send`, `/fleet chat` and `/fleet tool` need `peer:invoke`: mint it with
   `--scopes chat,chat:stream,sessions,tools,fleet:listen,peer:invoke`.
4. `--no-auth` never grants `peer:invoke`. Restart the server with authentication on.

### Fleet: connection drops repeatedly
Auto-reconnect is opt-in (`/fleet listen <url> --auto-reconnect`, optionally `--max-attempts <n>`). Without it, a single drop ends the session. With it, the listener uses exponential backoff. Check `/fleet status` for the current state. Persistent drops usually indicate a token scope issue or a network/firewall problem (Tailscale ACLs, port 3000 reachable?).

### Cannot find ripgrep / search is slow
Install ripgrep (see Prerequisites). Some searches have a slower fallback;
commands that require `rg` report an error when neither a bundled nor a system
binary is available.

### Stream errors mid-response (ECONNRESET, "socket hang up")
Enable opt-in stream retry:
```bash
export CODEBUDDY_STREAM_RETRY=1     # Exponential backoff, 4 attempts max
buddy
```
Trade-off: a retried stream restarts from the beginning, so you may see duplicated content across the retry boundary. Stream retry is opt-in.

### Cowork launch fails after a Windows or Electron update
If Cowork reports that it cannot locate `better_sqlite3.node`, rebuild the
native Electron module:

```bash
buddy install-gui
```

For source checkouts you can also run:

```bash
cd cowork
npm run rebuild
```

`buddy install-gui` (source checkout only) uses Cowork's own Electron binary and
rebuilds Cowork native modules, which keeps `better-sqlite3` aligned with the
Electron runtime that launches the app. A failed rebuild, a missing Electron
executable or a failed build ends with a non-zero exit code.

### More
- `buddy doctor` — full environment check
- [`docs/fleet-guide.md`](fleet-guide.md) — Fleet-specific issues and architecture
- [`CHANGELOG.md`](../CHANGELOG.md) — what changed when
- [GitHub Issues](https://github.com/phuetz/code-buddy/issues) — known problems

### WhatsApp connector: explicit installation

The WhatsApp channel supports QR pairing, messages, media and groups. Its Baileys
connector is excluded from the standard installation. Install the supported version
**in the Code Buddy installation directory** to enable it.

In a development checkout (containing `src/index.ts`), keep development dependencies:
`--omit=dev` removes tools such as `tsx` and `vitest`. `npm ci` restores them.

```bash
npm install --no-save --ignore-scripts @whiskeysockets/baileys@6.7.23
```

For an installed package, including a global installation, use `--omit=dev`:

```bash
cd "$(npm root -g)/@phuetz/code-buddy"
npm install --no-save --omit=dev --ignore-scripts @whiskeysockets/baileys@6.7.23
```

In Windows PowerShell, replace the first line with
`Set-Location (Join-Path (npm.cmd root -g) '@phuetz/code-buddy')`. In cmd.exe,
run `npm root -g`, then `cd /d "reported-path\@phuetz\code-buddy"`.

The channel diagnostic prints the command for its installation directory: it omits
`--omit=dev` when `src/index.ts` is present and includes it otherwise.
`--ignore-scripts` prevents installation scripts from running; Baileys uses its script
only to check the Node version. Loading with these flags has been verified on Linux.
With npm 11, installing without that flag can print an unapproved-script warning;
script approval is not required to load the connector.
Installing in an unrelated project does not make the module available to Code Buddy.
`npm ci` restores the standard installation; reinstall the connector afterwards if needed.
Starting the channel without the connector prints its installation command.

Baileys adds `libsignal`, declared GPL-3.0. This is an explicit operator choice:
review the licenses before redistribution. Generate a local inventory with
`node scripts/audit-installed-licenses.mjs`.
