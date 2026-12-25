# Security

## Permission Modes

Set via `--permission-mode <mode>` CLI flag. Checked by `ConfirmationService` before every approval prompt.

| Mode | Description |
|:-----|:------------|
| `default` | Standard confirmation flow |
| `plan` | Read-only research mode (restricts to Read/Search/Think/Plan tools) |
| `acceptEdits` | Auto-approve file edits |
| `dontAsk` | Skip confirmation prompts |
| `bypassPermissions` | Skip all permission checks |

Security modes (`suggest`, `auto-edit`, `full-auto`) provide an additional layer of control via `/mode`.

## Guardian Agent (AI-Powered Approval)

An AI-powered automatic approval reviewer (`src/security/guardian-agent.ts`):

- Risk scoring 0-100 for each operation
- **Auto-approves** score < 80
- **Prompts user** score 80-90
- **Denies** score >= 90
- **Always-safe set** (no LLM call needed): `read_file`, `grep`, `glob`, `plan`, `reason`
- **Always-denied patterns**: `rm -rf /`, fork bombs, `drop database`
- 90-second timeout, fail-closed design

## Confirmation Service

Singleton for destructive operations. Check order:
1. Permission mode
2. Declarative rules (gitignore syntax: `Read(~/Documents/*.pdf)`, `Edit(src/**,!src/tests/**)`)
3. Session flags
4. Guardian Agent

## Sandbox Tiers

### OS Sandbox (Native)

The Bash execution policy first attempts its workspace sandbox; a refused boundary or unavailable backend requires explicit confirmation before host execution. The additional spawn wrapper is opt-in through `CODEBUDDY_NATIVE_SANDBOX=true` (or the explicit `bwrap`, `landlock`, or `seatbelt` backend values). When unset, this additional wrapper leaves the spawn unchanged; it does not disable the workspace execution policy. When enabled, backend selection is fail-closed: on Linux, usable Bubblewrap is preferred and Landlock is selected if Bubblewrap is unusable but its ABI and Python helper are available; execution is refused when no backend can be applied. On macOS, `sandbox-exec` is selected when available.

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

Containerized execution with memory limits, network isolation, and timeouts. Auto-sandbox router automatically routes dangerous commands (npm, pip, cargo, make) to Docker when available.

In `workspace-write` mode on Linux (Bubblewrap) and macOS (Seatbelt), the workspace and any `--add-dir` directories are writable while `.git`, `.codebuddy`, and credential directories stay read-only or masked. Session flags and project `allow` rules never replace explicit confirmation when a command crosses the sandbox boundary. The OS sandbox library also refuses unconfined fallback by default, including its direct `exec`/`execute` APIs and command exclusions. Its explicit `allowUnsandboxed` library opt-in is not used by the Bash workspace policy. `danger-full-access` is an explicit unrestricted mode,
not the workspace protection policy.

The optional `CODEBUDDY_NATIVE_SANDBOX` spawn wrapper mounts `projectRoot` and `--add-dir` roots read-write under Bubblewrap and Seatbelt while keeping metadata read-only and masking hidden paths. Its bubblewrap scratch directory is an ephemeral tmpfs mounted
at `.codebuddy-native-sandbox-tmp`; the host directory stays empty. The pure
Landlock fallback has no private mount namespace and therefore denies writes while still reading the project. The Seatbelt wrapper
denies `.codebuddy` paths after its write grants.

The direct OS sandbox constructor also defaults to the workspace tier. The
selected tier is retained by the mode factory, so host bind mounts cannot
become writable through the low-level API's implicit working-directory mount.

Timezone support via `CODEBUDDY_TZ` env or `timezone` config.

### OpenShell Sandbox

NVIDIA OpenShell-compatible backend with `mirror` (local mount) and `remote` (HTTP API) workspace modes. Pluggable via `SandboxRegistry` (Strategy pattern, priority-ordered).

## SSRF Guard

Protection on all outbound HTTP calls:
- Blocks RFC-1918 private ranges, loopback, link-local
- Blocks IPv4 bypass vectors: octal, hex, short form
- Blocks IPv6 transition addresses: NAT64, 6to4, Teredo, IPv4-mapped
- Async DNS resolution check before every fetch

## Environment Variable Blocklist

Blocks dangerous env vars from sandbox child processes (`src/security/env-blocklist.ts`):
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

## Policy Amendments

When commands are blocked, the system suggests allow rules. Rules persist to `.codebuddy/rules/allow-rules.json`. Command canonicalization strips shell wrappers (e.g., `/bin/bash -c "npm test"` becomes `npm test`). Banned prefixes (interpreters, shells, `sudo`) are never suggested.

## Secrets Detection

14 regex patterns detect secrets in code: AWS keys, GitHub tokens, Stripe keys, JWTs, private keys, and more. Available via `scan_secrets` tool and `/secrets-scan` command.

## Dependency Vulnerability Scanner

Runs npm/pip/cargo/go audit and parses JSON output. Available via `scan_vulnerabilities` tool and `/vulns` command.

## Loop Detection (3-Tier)

| Tier | Mechanism | Threshold |
|:-----|:----------|:----------|
| 1 | Tool call repetition (hash of name+args) | 5 consecutive identical calls |
| 2 | Content chanting (50-char chunk hashing) | 10 repeats within 250 chars |
| 3 | LLM diagnostic (separate model call) | After 30 turns, every 10 turns |

## Omission Placeholder Detection

Before any file write/edit, content is scanned for patterns like `// ... rest of code`, `// remaining methods ...`. If detected in new content but not in old content, the edit is blocked to prevent silent code deletion.

## Output Sanitizer

Strips model control tokens from responses: GLM-5 (full-width), DeepSeek (`<think>`), ChatML (`<|im_start|>`), LLaMA (`[INST]`, `<<SYS>>`), zero-width characters.

## Ghost Snapshots (Undo/Redo)

Git-based undo via shadow refs (`refs/codebuddy/ghost/`). Auto-commits workspace state before each turn. Max 50 snapshots. Undo restores latest ghost commit.

## Code Safety

| Feature | Description |
|:--------|:------------|
| Generated Code Validator | Pre-write scan for eval, XSS, SQL injection, hardcoded secrets |
| Pre-Write Syntax Validator | Balanced delimiters, template literals, indentation |
| Atomic Rollback | All-or-nothing patch application with file state backup |
| Atomic Transactions | Multi-file edits rolled back on first failure |
| AST Bash Validation | tree-sitter-based command parsing with dangerous pattern checks |
| Bash Checkpoints | Pre-snapshot of files targeted by destructive commands |
| Diff Preview | Shows diffs before approval with magnitude-based re-confirmation |

## Server Authentication & JWT Tokens

When running `buddy server` (or accessing the REST API / Fleet endpoints), authentication is enabled by default (fail-closed in production, or when `JWT_SECRET` is set). Unauthenticated mode (`--no-auth`) is strictly restricted to loopback (`127.0.0.1`).

### Minting JWT Tokens

`buddy token` mints a signed JWT for the REST API
and the mobile PWA. The signing secret is **never printed or logged**. If it
is missing, the command exits 2 with a clear refusal. `buddy token` adds the `approvals` scope to the default user role so the PWA can answer confirmations. `buddy fleet token` uses the same options but adds `fleet:listen` and `peer:invoke` instead, and does not grant `approvals`.

Secret resolution, in order: `--env <service.env>` (reads `JWT_SECRET` from a
systemd/env file) → the process environment → `~/.codebuddy/server.env` if
that file exists.

```bash
# Default: user=mobile, role=user, 30 days, role scopes
JWT_SECRET="<your-secret>" buddy token --url http://127.0.0.1:3000

# Service env file (no need to export JWT_SECRET in the current shell)
buddy token --env /etc/codebuddy/mobile.env --user demo --days 7

# Scripts: JSON on stdout (jq -r .token). Human output is the JWT, expiry, and
# the PWA open URL: <base>/__codebuddy__/mobile/#token=<jwt>
buddy token --json --url http://127.0.0.1:3000

# QR in the terminal (requires `qrencode`; otherwise prints an install hint)
buddy token --qr --url http://127.0.0.1:3000

# Send the open URL as a private Telegram message (expiry warning included)
buddy token --telegram --url http://127.0.0.1:3000

# Fleet peer (override scopes):
buddy fleet token --user peer-node --scopes peer:invoke,fleet:listen,chat --ttl 30d
```

The PWA stores `#token=…` in `sessionStorage` like the login form, then
`history.replaceState`s the hash away and authenticates. Opening that URL on
the phone is the installer's path (audit B-8): no copy-paste of the JWT.

`--telegram` needs `CODEBUDDY_SENSORY_ALERT_TOKEN` and
`CODEBUDDY_SENSORY_ALERT_CHAT` (environment or the same `--env` file).

```bash
TOKEN=$(JWT_SECRET="<your-secret>" buddy token --user test-client --json | jq -r .token)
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
