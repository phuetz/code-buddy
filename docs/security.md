# Security

## Permission Modes

Set via `--permission-mode <mode>` CLI flag. Checked by `ConfirmationService` before every approval prompt.

| Mode | Description |
|:-----|:------------|
| `default` | Standard confirmation flow |
| `plan` | Read-only research mode (restricts to Read/Search/Think/Plan tools) |
| `acceptEdits` | Auto-approve file edits |
| `dontAsk` | Auto-approve non-destructive tools; destructive tools still ask |
| `bypassPermissions` | Auto-approve everything the mode decides; deny rules, the policy engine and the sandbox boundary still apply |

The security-mode names (`suggest`, `auto-edit`, `full-auto`) are aliases of these permission modes (`--security-mode`, `/security mode`).

## Native Git identity

The native `git` tool checks identity before a commit, before `autoCommit` stages
files and again at commit time, before creating a stash and before `pull` (which
may create a merge commit, even if a fast-forward is expected). A committing
`cherry-pick` keeps the original author and checks only the committer. Popping
a stash and `cherry-pick --no-commit` need no identity.

The CLI captures the operator's Git environment before loading project settings.
For each name and email address separately, an explicit `GIT_AUTHOR_*` or
`GIT_COMMITTER_*` value wins, followed by the corresponding `author.*` or
`committer.*` key, then `user.*`. The last value of each key wins. Only direct
system, global and operator command settings can supply missing fields.
An incomplete identity stops the operation.

A second Git configuration read checks the effective values in this checkout,
including local and worktree settings and all active includes. Git evaluates
`gitdir:`, `onbranch:` and `hasconfig:` conditions. Even a global include can
point into a project, so included settings can veto a different identity but
cannot supply one. These reads use guarded Git commands without a shell.
Each configuration query has a four-second timeout and rejects output larger
than 1 MiB or invalid UTF-8. The operator's configuration
overrides are confined to identity reads and cannot enable filters or hooks
on the native command.

On mismatch the error shows only the proposed identities. In the affected
checkout, run `git config --show-origin --get-all user.email`. Check `user.name`
and the corresponding author and committer keys the same way. Align or remove
a stale repository value. If an included profile is intentional, set the
affected fields explicitly before starting Code Buddy.

To choose both identities explicitly, set all four variables in the shell that
starts Code Buddy. Replace these examples with your preferred name and address.
Dates alone do not confirm a choice.

```sh
export GIT_AUTHOR_NAME='Example User' GIT_AUTHOR_EMAIL='work@example.invalid'
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME" GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"
```

```powershell
$env:GIT_AUTHOR_NAME = 'Example User'
$env:GIT_AUTHOR_EMAIL = 'work@example.invalid'
$env:GIT_COMMITTER_NAME = $env:GIT_AUTHOR_NAME
$env:GIT_COMMITTER_EMAIL = $env:GIT_AUTHOR_EMAIL
```

## Confirmation Service

Single gate for operations that need approval (`src/utils/confirmation-service.ts`). No AI reviewer takes part in the decision. In order:

1. Dry-run mode: the operation is logged, not executed.
2. Refusals, which no convenience setting overrides: policy engine `deny` (including the kill switch), permission mode (for example `plan`), declarative `deny` rule.
3. Automatic approvals, skipped when the action requires a decision or modifies the agent itself: `CODEBUDDY_AUTO_CONFIRM=true`, policy engine `allow`, permission mode, declarative `allow` rule.
4. Grants already given in the session.
5. Otherwise someone is asked: MCP client, Cowork dialog, mobile web client, remote channel or terminal. Without any of them the operation is refused.

Declarative rules use a gitignore-like syntax: `Read(~/Documents/*.pdf)`, `Edit(src/**,!src/tests/**)`.

The `execute_code` tool accepts string data variables named `CUSTOM_*`. Other caller overrides are rejected before creating run artifacts. While an imported skill is installed, every run outside the OS sandbox requires fresh human approval, even for simple calculations. The script allowlist does not cover documents such as `SKILL.md`. Without a reviewer, the tool refuses before creating run artifacts. Isolating environment variables alone does not restrict file access. The normal runner still inherits the operator environment apart from interpreter and loader overrides.

### Imported skills and host processes

The tool dispatcher checks the current skill roots on every call. An `imported-*` directory or link, including a documentation-only skill, activates the host restriction. A missing root is empty. An unreadable root triggers the same restriction as an import. Removing execute permissions or approving an individual script does not disable this restriction.

The reviewed inventory in `src/config/data/imported-skill-tools.json` covers the built-in adapters. Aliases inherit their primary tool's decision. Only tools reviewed as having no launcher and the three tools with dedicated execution guards can proceed to their ordinary checks. Bash keeps its sandbox and explicit host escalation. Both `code_exec` and unconfined `execute_code` require a fresh decision. All other tools, including unclassified extensions, are refused even with automatic approval or a saved session grant. This conservative rule can also refuse a read-only operation of a multipurpose tool. For file inspection, `view_file`, `file_search` and `list_directory` remain available subject to the normal access checks.

The same restriction covers local device commands and delayed script, build and command pre-check launches. A refused pre-check skips its job. A subagent must stay within the schemas offered to it, and the default multi-agent executor needs its session handler. An integration callback retains its veto after service review. These checks do not stop processes already running or isolate arbitrary code embedded by the operator.

## Sandbox Tiers

### OS Sandbox (Native)

The Bash execution policy first attempts its workspace sandbox. If no compatible backend is available, host execution requires explicit confirmation. A policy or isolation refusal stops the command. No failed sandbox command is offered a host retry, including network and write failures on Seatbelt. The additional spawn wrapper is opt-in through `CODEBUDDY_NATIVE_SANDBOX=true` (or the explicit `bwrap`, `landlock`, or `seatbelt` backend values). When unset, this additional wrapper leaves the spawn unchanged; it does not disable the workspace execution policy. When enabled, backend selection is fail-closed: on Linux, usable Bubblewrap is preferred and Landlock is selected if Bubblewrap is unusable but its ABI and Python helper are available; execution is refused when no backend can be applied. On macOS, `sandbox-exec` is selected when available.

Direct argument execution keeps the argument vector intact. It uses the configured native wrapper or the workspace sandbox. While user data is protected, direct arguments require the workspace sandbox with read-only mounts for those files. An incompatible backend, including an explicit standalone Landlock request, stops execution. Otherwise, a missing native backend requires a fresh host decision. The ripgrep helper limits searches to the session workspace, requires a read-only native sandbox and skips imported skill roots and classified file names.

| Mode | Write Access | Use Case |
|:-----|:------------|:---------|
| `read-only` | None | Untrusted analysis |
| `workspace-write` | Workspace (`-d` / `cwd`), `--add-dir <dir>` roots, and private `/tmp` (except `.git`, `.codebuddy`, secrets) | Default Bash tool sandbox on Linux & macOS |
| `danger-full-access` | Unrestricted | Deployment scripts |

#### Where the Agent Can Write (`-d` and `--add-dir`)

Inside the native `bash` sandbox (`bwrap` / `landlock+seccomp` on Linux, `sandbox-exec` on macOS):

- **Writable by default**: the workspace directory (`-d <dir>` or launch `cwd`). A private `/tmp` tmpfs (`TMPDIR=/tmp`) and `/tmp/home` (`HOME=/tmp/home`) are also writable inside each command as ephemeral scratch, wiped when the tool call exits — never store deliverables in `/tmp`.
- **Adding an external writable directory**: pass `--add-dir <dir>` on the CLI (`buddy -d ./repo --add-dir /path/to/deliverables`). Each `--add-dir` target must exist, is resolved via `realpath`, and is mounted read-write (`--bind`) in the `bash` sandbox as well as allowed for file tools.
- **No silent lost writes**: on Linux, the temporary root (`/`) and `/dev` inside Bubblewrap are sealed read-only (`--remount-ro`), while `HOME` points to the ephemeral `/tmp/home` scratch directory inside the sandbox (never exposing the host `$HOME`). Any `mkdir -p` or file write outside `-d`, `--add-dir`, and the ephemeral `/tmp` scratch fails immediately with a non-zero exit code and a diagnostic naming the blocked path, reminding that `/tmp` is ephemeral scratch, and suggesting `--add-dir <dir>`.
- **Always refused / protected**: `/`, `/etc`, `/tmp`, `$HOME` as a whole, any ancestor of `$HOME`, and secret directories (`~/.ssh`, `~/.gnupg`, `~/.codebuddy`, `~/.codex`, `~/.claude`, `~/.aws`, `~/.kube`, `~/.docker`, etc.) are refused as `--add-dir` targets (including via symlinks). Inside writable roots and added directories, existing `.git` and `.codebuddy` directories remain read-only (`--ro-bind` / `--ro-bind-try`) and hidden secret/imported-skill subpaths stay masked; the sandbox never deletes host `.codebuddy` directories created concurrently outside it.

#### Création de noms protégés absents sous Linux x64

Le courtier seccomp de `OSSandbox` est activé lorsqu'une racine inscriptible
ne contient pas encore tous les noms protégés. Il refuse les créations portant
les noms `.codebuddy`, `.agents`, `.ssh`, `.gnupg` et `.aws`. Un `.git` absent
reste créable pour `git init` ; les métadonnées déjà présentes restent masquées.

Les ouvertures avec création (`open`, `openat`, `creat`, `openat2`) refusent
**tout lien symbolique final**, même vers un fichier ordinaire existant, avec
`O_NOFOLLOW`. Une redirection `echo texte > lien` peut donc échouer avec
`Too many levels of symbolic links` ; utiliser directement le chemin ordinaire
autorisé. Le refus est appliqué par le noyau pendant l'ouverture, même si un
autre processus remplace le lien après le contrôle du chemin. Les liens dans
les répertoires parents et les ouvertures sans création gardent leur comportement.

Ce courtier nécessite `/usr/bin/python3` visible dans le bac et les opérations
seccomp de notification/transfert de descripteur utilisées par le script ; leur
absence ne déclenche pas de repli hors bac. Cette médiation ne constitue pas une
garantie générale contre tous les mécanismes de création du noyau : notamment,
les opérations `io_uring` ne sont pas médiées par ce courtier.

### Docker Sandbox

Containerized execution with memory limits, network isolation, and timeouts. The Bash execution policy can use it when no native sandbox is available, and the `run_script` tool runs scripts in it.

In `workspace-write` mode on Linux (Bubblewrap) and macOS (Seatbelt), the workspace and any `--add-dir` directories are writable while `.git`, `.codebuddy`, and credential directories stay read-only or masked. A refusal during sandbox preparation, isolation or execution ends the attempt on every backend. There is no host retry. If a compatible backend is missing before launch, session flags and project `allow` rules cannot grant host approval. The OS sandbox library also refuses unconfined fallback by default, including its direct `exec`/`execute` APIs and command exclusions. Its explicit `allowUnsandboxed` library opt-in is not used by the Bash workspace policy. `danger-full-access` is an explicit unrestricted mode,
not the workspace protection policy.

The optional `CODEBUDDY_NATIVE_SANDBOX` spawn wrapper mounts `projectRoot` and `--add-dir` roots read-write under Bubblewrap and Seatbelt while keeping metadata read-only and masking hidden paths. Its bubblewrap scratch directory is an ephemeral tmpfs mounted
at `.codebuddy-native-sandbox-tmp`; the host directory stays empty. The pure
Landlock fallback has no private mount namespace and therefore denies writes while still reading the project. The Seatbelt wrapper
denies `.codebuddy` paths after its write grants.

The direct OS sandbox constructor also defaults to the workspace tier. The
selected tier is retained by the mode factory, so host bind mounts cannot
become writable through the low-level API's implicit working-directory mount.

Timezone support via `CODEBUDDY_TZ` env or `timezone` config.

## SSRF Guard

Applied where a URL comes from the conversation or from content (web fetch, browser tools, link preview, scheduled delivery). Calls to the model providers and services you configure do not go through it.
- Blocks RFC-1918 private ranges, loopback, link-local
- Blocks IPv4 bypass vectors: octal, hex, short form
- Blocks IPv6 transition addresses: NAT64, 6to4, Teredo, IPv4-mapped
- Async DNS resolution check before every fetch

## Environment Variable Blocklist

Blocks dangerous env vars from OS sandbox child processes (`src/security/env-blocklist.ts`):
- `LD_PRELOAD`, `_JAVA_OPTIONS`, `GLIBC_TUNABLES`
- `DYLD_*` (macOS)
- `GIT_*`, `NPM_CONFIG_*`

## Secrets Vault

AES-256-GCM encrypted vault with scrypt KDF:

```bash
buddy secrets list               # List stored secrets
buddy secrets set <name> <value> # Store a secret
buddy secrets get <name>         # Retrieve a secret
buddy secrets remove <name>      # Remove a secret
buddy secrets rotate             # Rotate encryption key
buddy secrets audit              # View audit trail
buddy secrets import-env         # Import from environment
```

## Write Policy

`src/security/write-policy.ts` controls file writing behavior:
- `strict` -- forces `apply_patch` format (used by `buddy dev`)
- `confirm` -- confirm each write
- `off` -- no restrictions

## Exec Policy (Prefix Rules)

Token-array prefix matching (safer than regex):

```bash
buddy execpolicy check "git push --force"
buddy execpolicy check-argv git push --force
buddy execpolicy add-prefix git push --action deny
buddy execpolicy dashboard
```

## Secrets Detection

27 regex patterns detect secrets in code: AWS keys, GitHub tokens, Stripe keys, JWTs, private keys, and more. Available via `scan_secrets` tool and `/secrets-scan` command.

## Dependency Vulnerability Scanner

Runs npm/pip/cargo/go audit and parses JSON output. Available via `scan_vulnerabilities` tool and `/vulns` command.

## Tool Loop Guard

Inside one agent task, the same tool called with the same arguments and giving the same result, or failing again, draws one warning and then stops the task (`src/agent/execution/tool-loop-guard.ts`). Identical failed calls warn at 2 and stop at 3. Thresholds: `[tool_loop_guardrails]` in `config.toml`.

## Omission Placeholder Detection

When the text editor creates or edits a file, content is scanned for patterns like `// ... rest of code`, `// remaining methods ...`. If detected in new content but not in old content, the edit is blocked to prevent silent code deletion.

## Output Sanitizer

Strips model control tokens from responses: GLM-5 (full-width), DeepSeek (`<think>`), ChatML (`<|im_start|>`), LLaMA (`[INST]`, `<<SYS>>`), zero-width characters.

## Checkpoints (Undo)

File-editing tools save a checkpoint before they write; `/undo` restores it and refuses when the file was changed outside the agent in the meantime.

## Code Safety

| Feature | Description |
|:--------|:------------|
| Generated Code Validator | Off by default; `CODEBUDDY_CODE_VALIDATION=warn` or `block` scans added code for eval, XSS, SQL injection, hardcoded secrets |
| Script Syntax Check | `run_script` refuses a script that does not parse |
| Atomic edits | `apply_patch` and multi-edit apply nothing when one change does not resolve (a disk error during the writes can still leave a partial patch) |
| Reviewed diffs | `buddy review` applies an accepted diff with a checkpoint and rolls it back on failure |
| Shell validation | [Restricted command grammar](agents-reference.md#quand-le-terminal-demande-un-accord), native PowerShell AST and hard denials. Unknown syntax requires a fresh local terminal decision and fails closed without one. |
| Bash Checkpoints | Pre-snapshot of files targeted by destructive commands |

## Server Authentication & JWT Tokens

When running `buddy server` (or accessing the REST API / Fleet endpoints), authentication is enabled by default (fail-closed in production, or when `JWT_SECRET` is set). Unauthenticated mode (`--no-auth`) is strictly restricted to loopback (`127.0.0.1`).

### Minting JWT Tokens

Without `CODEBUDDY_OWNER_USER_ID`, every valid JWT counts as the host owner.
Both default tokens let the owner run the server agent and tools and consume
model quota for 30 days. [Separate users and limit token lifetimes](remote-access-tailscale.md#on-the-server)
before granting access.

`buddy token` mints a signed JWT for the REST API
and the mobile PWA. The signing secret is **never printed or logged**. If it
is missing, the command exits 2 with a clear refusal. `buddy token` adds the `approvals` scope to the default user role so the PWA can answer confirmations. `buddy fleet token` uses the same options but adds `fleet:listen` and `peer:invoke` instead, and does not grant `approvals`.

Secret resolution, in order: `--env <service.env>` (reads `JWT_SECRET` from a
systemd/env file) → the process environment → `~/.codebuddy/server.env` if
that file exists.

```bash
# For yourself: --user must match CODEBUDDY_OWNER_USER_ID. Defaults: user=mobile,
# role=user, 30 days, role scopes
JWT_SECRET="<your-secret>" buddy token --user operator --url http://127.0.0.1:3000

# Service env file (no need to export JWT_SECRET in the current shell)
buddy token --env /etc/codebuddy/mobile.env --user operator --days 7

# Scripts: JSON on stdout (jq -r .token). Human output is the JWT, expiry, and
# the PWA open URL: <base>/__codebuddy__/mobile/#token=<jwt>
buddy token --user operator --json --url http://127.0.0.1:3000

# QR in the terminal (requires `qrencode`; otherwise prints an install hint)
buddy token --user operator --qr --url http://127.0.0.1:3000

# Send the open URL as a private Telegram message (expiry warning included)
buddy token --user operator --telegram --url http://127.0.0.1:3000

# Fleet peer (only the two Fleet scopes):
buddy fleet token --user peer-node --scopes fleet:listen,peer:invoke --ttl 24h
```

The PWA stores `#token=…` in `sessionStorage` like the login form, then
`history.replaceState`s the hash away and authenticates. Opening that URL on
the phone is the installer's path: no copy-paste of the JWT.

`--telegram` needs `CODEBUDDY_SENSORY_ALERT_TOKEN` and
`CODEBUDDY_SENSORY_ALERT_CHAT` (environment or the same `--env` file).

```bash
TOKEN=$(JWT_SECRET="<your-secret>" buddy token --user operator --json | jq -r .token)
curl http://127.0.0.1:3000/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"qwen3:4b-instruct","messages":[{"role":"user","content":"Hello"}]}'
```

## Telemetry and remote endpoints

The default telemetry setting is `enabled: false`, `level: none`. Nothing is
collected until `/telemetry on`. That opt-in still does not supply a
destination: Sentry starts only when `SENTRY_DSN` is set, and OpenTelemetry
tracing starts only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. With neither
variable set, these exporters do not start. `DO_NOT_TRACK=1` disables
collection even when the saved setting is on. Use `/telemetry status` to see
the effective setting and whether either endpoint is configured;
`/telemetry off` disables both even when an endpoint is present. Changes may
require a restart. No installation identifier is written by this setting.

When tracing is enabled, the default host detector can send the host name and
host ID to the configured collector. Set `OTEL_NODE_RESOURCE_DETECTORS=none`
to omit detected resource attributes. Selecting `all` also enables OS and
service-instance detection. The process detector is excluded because command
arguments can contain prompts and credentials.

One-shot CLI prompts wait for the final trace export. Their default HTTP export
timeout is 1,000 ms. Set `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` in milliseconds
to choose a different timeout. The SDK also accepts `OTEL_EXPORTER_OTLP_TIMEOUT`
as a fallback.

## Native Modules Installation (`--allow-scripts`)

Code Buddy declares optional native add-ons such as `better-sqlite3`, `sharp`, `node-pty`, `tree-sitter*`, and `usearch`. The optional-dependency list also contains non-native packages, so its size is not a native-package count.

In **npm 11**, unreviewed dependency install scripts produce a warning but still run by default. **npm 12** blocks them with a warning by default. If an optional native add-on needs an install script during a global installation, allow that package by name using `--allow-scripts=<packages>`:

```bash
# Selectively allow the SQLite add-on during a global install
npm install -g --allow-scripts=better-sqlite3 @phuetz/code-buddy@latest
```

For a project-scoped install, use `allowScripts` in `package.json` or `.npmrc`;
passing `--allow-scripts` on that command is an error. See npm's
[version 11](https://docs.npmjs.com/cli/v11/commands/npm-install/#strict-allow-scripts)
and [version 12](https://docs.npmjs.com/cli/v12/commands/npm-install/#strict-allow-scripts)
install policies.

If a source install fails while fetching `@vscode/ripgrep` from GitHub, see
the [system-ripgrep workaround](install.md#ripgrep-download-blocked-during-npm-ci).
