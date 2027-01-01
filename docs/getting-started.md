# Getting Started

## Prerequisites

- **Node.js** 22.23.4 or higher (`engines.node: >=22.23.4`, required for both the CLI and the **Cowork** desktop GUI)
- **ripgrep** (recommended for faster search)
- **Docker** (optional, for Docker-backed execution. Other sandbox backends have their own requirements.)
- **Git** (for cloning, history and worktree features. The npm package can be installed without Git.)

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

The one-command installer (`install.sh`) targets Linux and macOS. It recognizes
x64, arm64 and armv7l and needs a compatible Node.js installation or download. On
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

Use the scoped package name shown above.
The npm release can lag the source; check `buddy --version` after installation.
Native add-ons (better-sqlite3, sharp, node-pty, tree-sitter, usearch, …) are
optional dependencies. If one fails to compile, its feature may be limited or unavailable.
The core CLI can still run. npm 11 warns about unreviewed install scripts but still runs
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
It also skips the workspace `prepare` script. The root build compiles
`companion-core` first. If you typecheck before building, run
`npm --workspace=@phuetz/companion-core run build` first. With a complete cache:

```bash
npm ci --offline --ignore-scripts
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

`buddy provider use ollama` keeps an installed choice or recommends an installed
model. It does not download a model. If the check fails, start Ollama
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

Choose a provider with `buddy onboard` or `buddy provider use`. The `buddy --setup`
wizard has no provider menu. If the saved provider is a CLI with no address,
pressing Enter at the URL prompt keeps the CLI provider and skips straight to the theme.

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

## First run with a local model or a subscription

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
                     #    Attempts FizzBuzz against failing tests, then checks the result.

buddy onboard        # Interactive guided setup. If a free provider is detected,
                     #    it offers the quick path; on a blank machine, choose a provider.
                     #    Writes the config for you (no env var to type).
buddy try            # test ChatGPT or Ollama. For an API key, see --use-api-key above.

buddy                # Start chatting once a provider is configured.
buddy --prompt "analyze the codebase structure"   # one-shot / headless (JSON on stdout)
buddy --prompt "analyze the codebase structure" --output-format text   # plain answer only
```

On the first interactive launch, `buddy` offers local setup automatically when
Ollama is already available. The coding demo starts with an unfinished function
and real failing tests. The agent tries to complete the function and run the tests.
Code Buddy independently checks 30 outputs and verifies that tests ran.

`buddy login` needs an interactive terminal and a browser. If the browser does
not open automatically, copy the complete URL printed in the terminal into its
address bar and keep the terminal open until sign-in finishes. The link expires
when the login attempt ends (after five minutes). `--no-browser` does not start
the sign-in at all and exits with an explanation; there is no device-code mode
for ChatGPT. Without a display, use a local model instead (`buddy onboard`).

`buddy try` gives the agent up to 12 tool rounds. The independent verification
has a 30-second timeout. A cold model can take several minutes. It must **call tools**
(edit files, run commands): use a `qwen3` tag such as `qwen3:8b`, `devstral`, or
`qwen2.5-coder:14b` and above. `qwen2.5:7b`, `qwen2.5-coder:7b` and `llama3` 8B can
chat, but Code Buddy treats them as chat-only, so `buddy try` cannot go green with them.

`buddy onboard` also needs a terminal because it asks questions. In a pipe or CI
job, configure provider environment variables and use `buddy doctor` for a
non-interactive check. Without a configured provider, `buddy doctor` can report
zero errors but still exit with status 1 because chatting is not ready.

### Local inference and subscription access

- **Local inference (Ollama).** Start [Ollama](https://ollama.com) on this machine
  and run `buddy onboard`. With an empty model list it can offer to download the
  configured default (normally `qwen3:8b`). Set `CODEBUDDY_PROVIDER=ollama` to
  select Ollama even with a ChatGPT login. Check `OLLAMA_HOST` and `OLLAMA_BASE_URL`.
  Provider selection alone does not keep traffic on this machine. Install models
  first, then see [local-only mode and its limits](providers.md#local-only-mode).
- **ChatGPT subscription.** `buddy login` uses your plan through the Codex backend.
  Your plan's usage limits apply.

> Stuck? `buddy doctor` prints a ready / not-ready verdict first, then the checks.
> Stop affected processes first. [Automatic repairs can download an Ollama model and delete `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs).
> When offered, `buddy doctor --fix` selects an installed Ollama model or tries
> to pull the configured default if the list is empty. It does not install Ollama
> or replace another saved provider. To switch, run `buddy provider use ollama`.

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
| `buddy try` | Run a coding demo with ChatGPT or Ollama by default. An explicit `--base-url` takes priority, and that endpoint may charge for use. |
| `buddy onboard` | Interactive setup; uses a detected free path or asks you to choose one. |
| `buddy login` | Sign in with a ChatGPT subscription (no API key). |
| `buddy` | Start an interactive session. |
| `buddy -p "…"` | One-shot / headless (great for scripts and CI). |
| `buddy doctor [--fix]` | Check readiness. For repairs, stop affected processes first. [Ollama download and deletion of `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs). |
| `buddy doctor --json --offline` | Stable JSON report with no network call (no live key check, no OAuth refresh, no local probe) plus the Integrations section: LM Resizer protocol, Code Explorer freshness, MCP config, resource catalog, skills. `--integrations` adds that section to the text output. |
| `buddy triage [--json] [--out <dir>]` | Listed in `buddy --help-all`. Local support bundle: offline doctor (no child process), versions, recent failed runs, a bounded masked log tail and config **key names** only, plus a prompt ≤ 8 KiB. Requests POSIX mode 0600 for files in a fresh 0700 directory (default `~/.codebuddy/triage/`). Nothing is sent and no agent is started; a section the secret scanner still flags is withheld, and nothing is written if the scan fails. Review `prompt.md`, then run the printed command yourself. |
| `buddy --continue` | Resume your last session. |
| `buddy --init` | Drop a `.codebuddy/` + `AGENTS.md` into the current repo. |

You can start without setting environment variables. By default, `buddy try`
looks for a ChatGPT login or a reachable Ollama model.

## Built-in Utilities & Migration

Code Buddy includes standalone CLI utilities for cost tracking, changelog generation, project onboarding, and configuration migration:

| Command             | Description                                                                                                                    | Main Options                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `buddy cost`        | Read-only cost/token dashboard, or measured per-model TTFT/TTFM percentiles with `--latency`                                    | `--by <model\|provider\|day>`, `--since <7d\|YYYY-MM-DD>`, `--last`, `--session <id>`, `--latency`, `--json` |
| `buddy changelog`   | Generate structured release notes from Conventional Commits in Git history                                                     | `--since <tag\|YYYY-MM-DD\|ref>`, `--to <ref>`, `--out <file.md>`, `--json`                     |
| `buddy import`      | Import project rules and MCP servers from Cursor, Cline, Copilot, or Claude Code into `CODEBUDDY.md` and `.codebuddy/mcp.json` | `--from <path>`, `--dry-run`                                                                    |
| `buddy explain`     | One-shot repository explanation report (conventions, hotspots, risks) as Markdown or self-contained HTML | `--out <f.md\|.html>`, `--depth <quick\|deep>`, `--html` |
| `buddy dev explain` | Summarise repository conventions, architecture, critical paths, and workflows from a fresh repo profile                        | `buddy dev explain`                                                                             |

Run `buddy changelog` in a Git checkout to read its history. Outside a
checkout it reports “This directory is not a Git repository” and the path.
Use `buddy changelog --self` to list up to five entries from the packaged changelog without Git. Use `--limit` to change the count (1–50).

## In-Chat Context & Code Intelligence: @file Mentions and LSP Tools

### Explicit `@file` Mentions

In interactive chat, mention files using `@path/to/file` (with fuzzy autocomplete and keyboard navigation):

- **Project containment:** The resolver rejects absolute paths and paths that leave the project after normalization or symlink resolution. An internal `..` segment can resolve inside the project.
- **Safety caps:** The default limit is 100 KiB per file. The resolver rejects suspected binary data and invalid UTF-8.
- **Ephemeral context:** Resolved file content is injected ephemerally into the turn prompt and does not permanently inflate conversation history.

### Read-Only LSP Navigation Tools

Code Buddy connects to configured language servers to expose 5 read-only semantic navigation tools:

- `lsp_definition` — Resolve semantic definitions for a symbol or 1-based line:column.
- `lsp_references` — Find usages and callers across the codebase.
- `lsp_hover` — Return type signatures and documentation for a symbol or position.
- `lsp_symbols` — Return document outline (classes, functions, methods, variables).
- `lsp_diagnostics` — Return compiler/typechecker diagnostics, errors, and warnings for a file.

<a id="onboarding-the-cowork-gui-ollama-0"></a>

## Onboarding the Cowork GUI (Ollama)

Code Buddy also has a desktop GUI — **Cowork**. It installs **only from a source
checkout** of the repository (or from a Cowork AppImage built from it): the npm
package carries no `cowork/` folder, and `buddy install-gui` run from an npm
installation stops with an error and a non-zero exit code. From the built checkout,
run `node dist/cli-boot.js install-gui` to use that copy even if a global `buddy` is installed.
It installs Cowork's dependencies, checks Electron, rebuilds `better-sqlite3`
and runs `npm run build:vite`. A failed step stops the installation. On Linux, do **not** run the
full packager (`npm run build:gui` / `cowork`'s `npm run build`): that path
downloads standalone Node/Python runtimes and electron-builder installers.
Follow [`cowork/DEV-LINUX.md`](../cowork/DEV-LINUX.md) (`npm run build:vite` in
`cowork/`, then run `node dist/cli-boot.js gui` from the repository root). The `build:vite` script raises Node's heap limit. Calling
Vite directly can stop with `JavaScript heap out of memory`. Plan for about
6 GB of free RAM. On first launch a guided
wizard takes you from zero to your first chat. Here is the full journey against a **local Ollama**
model without an API key. (The captures used `qwen2.5:7b-instruct`, which is fine for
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
   session). Choose a workspace before asking for file edits. The file tools
   check writes against the workspace. A folder choice alone does not isolate external programs.

   ![Onboarding — workspace](assets/onboarding/03-workspace.png)

4. **Capabilities.** Opt into the companion features you want (voice, camera, notifications, channels).

   ![Onboarding — capabilities](assets/onboarding/04-capabilities.png)

5. **Ready.** Setup is kept separate from your real sessions, so Buddy can introduce itself and
   propose the next useful action.

   ![Onboarding — ready](assets/onboarding/05-ready.png)

6. **First prompt.** Type a request in the welcome composer.

   ![Onboarding — first prompt](assets/onboarding/06-first-prompt.png)

7. **First response.** The reply streams from the model you saved in Cowork.
   In this example, local Ollama ran `qwen2.5:7b-instruct` and returned 33 tokens in about six seconds.
   For coding tasks that edit files, the model must be able to call tools: a `qwen3` tag, or
   `qwen2.5-coder:14b` and above. `qwen2.5:7b` and `qwen2.5-coder:7b` can chat, but they cannot edit files.

   ![Onboarding — first response](assets/onboarding/07-first-response.png)

> The CLI also offers guided setup with `buddy onboard`. It can check an API key
> against the provider's `/models` endpoint. If the check cannot reach the service,
> you can choose to save the key and verify later. For Ollama it queries the model
> list and asks before downloading a model.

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
silently returning bad output. For routine edits in headless mode, use
`--permission-mode acceptEdits`. With `dontAsk`, destructive tools can still
require confirmation. Both modes retain workspace and policy checks.
`--auto-approve` cannot satisfy a request for approval of the exact edit.
Without an approval channel, a headless run refuses that edit and can still
exit `0`. Check the files and verification results.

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
buddy --setup                # API base URL, API key, default model and UI theme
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

The default tool budget is 50 rounds per turn, or 400 in YOLO mode. One round can include several calls. Use `--max-tool-rounds` to set the budget. Permissions and other limits still apply.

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

With memory enabled, the model is prompted to use `remember` for useful facts. It may miss a fact. Use `/memory remember <key> <value>` to save it explicitly. The default files are `.codebuddy/CODEBUDDY_MEMORY.md` for project memory and `~/.codebuddy/memory.md` for user memory.

Examples of facts worth saving:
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

Saved entries can be included in the prompt according to their scope and the available context budget. Use `/memory recent` to check what was saved.

<a id="fleet"></a>

## Talking to other Code Buddy instances (Fleet)

For access from another device, follow [Remote access over Tailscale](remote-access-tailscale.md).

Code Buddy can connect to other Code Buddy instances over your network so multiple agents can share events live and invoke each other's LLMs. This is the **Fleet Hub**. Skip it until `buddy try` has exited 0.

### Quickstart

Each `buddy server` process serves HTTP and the `/ws` WebSocket on one port.
Use a second process for a second peer. Use the same signing secret to start
the target server and mint its token. `--no-auth` does not enable `peer.chat`.

On the instance that should be observed and called:

The Bash blocks below use `openssl` and shell-specific variable syntax. A Windows PowerShell equivalent
uses Node's built-in crypto module (keep this terminal's secret private and use
the same value when minting tokens):

```powershell
$env:JWT_SECRET = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))"
$env:CODEBUDDY_OWNER_USER_ID = "operator"
buddy server --port 3000 --host 127.0.0.1
```

```bash
export JWT_SECRET="$(openssl rand -hex 32)"
# Keep the same secret for token creation. Without one, an authenticated production
# server refuses to start. Development servers generate a new secret on restart.
export CODEBUDDY_OWNER_USER_ID=operator     # other users do not get the owner's rights
buddy server --port 3000 --host 127.0.0.1   # REST + the fleet WebSocket on /ws (use your LAN/VPN address for another machine)
```

Without `CODEBUDDY_OWNER_USER_ID`, every valid JWT counts as the host owner.
[Separate users before sharing access](remote-access-tailscale.md#on-the-server).
The default tokens can run the agent and its tools and consume model quota.

Mint a token with the **same** `JWT_SECRET`. With the default `user` role, both
commands include `chat`, `chat:stream`, `sessions` and `tools`. **`buddy token` adds `approvals`**, which can authorize confirmation replies. **`buddy fleet token` adds `fleet:listen` and `peer:invoke`** and omits `approvals`.
A nonempty `--scopes` list replaces those defaults. A peer needs only these two:
```bash
JWT_SECRET="<the same secret>" buddy fleet token --user demo --scopes fleet:listen,peer:invoke --ttl 24h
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

### Calling the OpenAI-compatible REST API with curl

`buddy server` also exposes an OpenAI-compatible `/v1/chat/completions`
route. For an authenticated production server, configure `JWT_SECRET`.
Use a bearer token with the `chat` scope and add `chat:stream` for streaming
(see [Security](security.md)).

[Check owner access and token lifetime](remote-access-tailscale.md#choose-a-token-for-normal-use)
before issuing a token. You can mint a signed bearer token with `buddy token`, or use `buddy fleet token`
for `fleet:listen` and `peer:invoke` instead of `approvals`.

```bash
# Mint a token for your own use (prints JWT, expiry, PWA open URL).
# --user must match CODEBUDDY_OWNER_USER_ID. Another user gets 403 on this API.
JWT_SECRET="your-secret" buddy token --user operator --url http://127.0.0.1:3000

# For a fleet peer (no REST chat):
JWT_SECRET="your-secret" buddy fleet token --user peer-node --scopes fleet:listen,peer:invoke --ttl 24h
```

### Open the PWA on a phone

`buddy token` prints an open URL `<base>/__codebuddy__/mobile/#token=<jwt>`.
Enable `CODEBUDDY_MOBILE_PWA=true` on the server to serve the PWA. Use a URL
reachable from the phone and keep the link private. The PWA reads the token
from the fragment and clears it.

```bash
# Show the URL + an ANSI QR (needs `qrencode`)
buddy token --env /etc/codebuddy/mobile.env --user operator --url https://your-host.example:3000 --qr

# Or send the open URL to your phone as a Telegram DM (expiry warning included)
buddy token --env /etc/codebuddy/mobile.env --user operator --url https://your-host.example:3000 --telegram
```

`--telegram` requires `CODEBUDDY_SENSORY_ALERT_TOKEN` and
`CODEBUDDY_SENSORY_ALERT_CHAT`. Scripts should use `--json` and read `.token`
/ `.url`. The signing secret is never printed.

For a local check, bind the unauthenticated listener to loopback. This limits
incoming connections. The server may still contact a remote model. Choose a
local provider and see [local-only mode](providers.md#local-only-mode) to limit outgoing requests.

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

By default `buddy server --no-auth` refuses to start on a non-loopback address.
The unsafe override `CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK=true` changes the
refusal to a warning. For network access, keep authentication on, set
`JWT_SECRET` and restrict access to trusted clients.

### Two stated objectives

The fleet hub serves two complementary goals (per the design doc):
1. **Real-time inter-AI collaboration** — multiple Claudes / Geminis observing the same project, exchanging messages
2. **Pilot local LLMs from any peer** — Ollama on one node, prompted from another over your Tailscale network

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
`skills`, `strategies` and `loop` subcommands are `propose-only` by default. For a single
run, set `CODEBUDDY_SELF_IMPROVE=true` and add `--apply` to keep validated changes.
With the variable unset, these commands refuse `--apply`.
**`CODEBUDDY_SELF_IMPROVE=auto-apply` can keep them without `--apply`.**
Without the flag, `cycle` and `loop` do not commit lessons to the Git learning store.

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
  `export CODEBUDDY_PROVIDER=ollama` (to override an active ChatGPT login), and
  `buddy doctor`. If you need `buddy doctor --fix`, stop affected processes first.
  [Automatic repairs can download an Ollama model and delete `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs).
  Avoid `llama3` 8B and `qwen2.5` under 14B for coding: Code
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
buddy doctor                # Inspect the findings
```
In 2.4.1, `buddy doctor --fix` treats locks older than one hour as stale.
Stop affected processes first. [Automatic repairs can download an Ollama model and delete `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs).

### Permission prompts on every tool call
Switch to a more autonomous mode:
```bash
buddy --permission-mode acceptEdits   # Auto-approve safe edits
buddy --yolo                          # YOLO mode ($100 default budget, configurable up to $1,000)
```
Or use `/yolo on` mid-session.

### Memory not persisting across sessions
`.codebuddy/CODEBUDDY_MEMORY.md` appears in your project only once a memory has been saved (`/memory remember <key> <value>`, or the agent's `remember` tool); `buddy --init` does not create it. Run `/memory recent` to inspect what the current session has persisted. If `/memory recent` shows "No memories yet.", make sure `memoryEnabled` is on in your config (default).

### Fleet: "AUTH_FAILED" or "Invalid credentials" when connecting to a peer
1. The URL must end with `/ws` (`ws://host:3000/ws`).
2. The token issuer and the target server must use the same `JWT_SECRET`.
   The connecting client only needs the token. Without the secret, an authenticated production server
   refuses to start. In development the generated secret changes on each restart.
3. Pass the token with `/fleet listen <url> --jwt <token>` (or
   `CODEBUDDY_FLEET_TOKEN`). `/fleet listen` needs the `fleet:listen` scope, and
   `/fleet send`, `/fleet chat` and `/fleet tool` need `peer:invoke`: mint it with
   `--scopes fleet:listen,peer:invoke`. A peer needs no other scope.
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
export CODEBUDDY_STREAM_RETRY=1     # Exponential backoff, 4 attempts by default
buddy
```
Trade-off: a retried stream restarts from the beginning, so you may see duplicated content across the retry boundary. Stream retry is opt-in.

### Cowork launch fails after a Windows or Electron update
If Cowork reports that it cannot locate `better_sqlite3.node`, rebuild the
native Electron module:

```bash
node dist/cli-boot.js install-gui  # from the built repository root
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
