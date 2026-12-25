# Security Policy

Code Buddy can read and write files, execute commands, call model providers, and
expose local or remote integrations. Security reports that cross one of those
trust boundaries are taken seriously.

## Supported versions

Security fixes target the latest published `1.x` release and the `main` branch.
Upgrade to the newest release before reporting a problem that may already be
fixed.

## Report a vulnerability privately

Do **not** open a public issue or discussion for a suspected vulnerability.
Use GitHub's private
[Report a vulnerability](https://github.com/phuetz/code-buddy/security/advisories/new)
form. If that form is unavailable, contact the maintainer through the
[maintainer's GitHub profile](https://github.com/phuetz) without sharing exploit
details publicly.

Include:

- the affected version, commit, platform, and installation method;
- the security boundary that was crossed and the expected boundary;
- minimal reproduction steps or a proof of concept;
- the realistic impact and required attacker capabilities;
- relevant file paths, logs, or screenshots with all secrets redacted.

Do not include live API keys, access tokens, private prompts, personal data, or
third-party credentials. Revoke and rotate any secret that may have been
exposed.

We aim to acknowledge reports within three business days, confirm the initial
triage within seven days, and coordinate remediation and disclosure with the
reporter. Complex or upstream issues may take longer. Credit is offered unless
the reporter prefers anonymity.

## Scope

High-value reports include:

- sandbox, workspace-root, path traversal, or command-policy escapes;
- bypasses of permission modes, confirmation gates, tool allowlists, or fleet
  safety checks;
- secret exposure through logs, configuration, telemetry, prompts, exports, or
  generated artifacts;
- authentication or authorization flaws in the HTTP server, gateway, MCP,
  fleet, browser automation, or Cowork desktop app;
- unsafe cross-project, cross-session, or remote-peer data access;
- dependency vulnerabilities with a demonstrated path through Code Buddy.

Usually out of scope unless they cross a Code Buddy security boundary:

- model hallucinations or prompt injection alone;
- provider availability, model output quality, or provider-side behavior;
- social engineering, self-XSS, or attacks requiring an already-compromised
  machine;
- automated scanner output without a reproducible impact;
- denial of service that requires trusted local access and has no privilege
  escalation or data exposure.

## Secure defaults and behavior changes (security audit of 2026-10-21)

The 2026-10-21 audit confirmed eight high-severity issues. The fixes below change
behavior on purpose; each one is covered by a regression test under
`tests/security/audit-2026-10-21/`.

- **Folder trust**: a repository's `.codebuddy/` hooks, MCP servers
  (`mcp.json`, `settings.json` `mcpServers`), `permissions.allow`,
  `trustedPlugins` and `autonomy.json` are loaded only from a folder you
  trusted (interactive question, `buddy trust [dir]`, or
  `CODEBUDDY_TRUST_PROJECT=true` for one process; only the operator's value
  counts, a value set by any `.env` file is discarded). Non-interactive runs ignore
  them with a warning. The decision is stored outside the repository, by real
  path; `/` and the home directory cannot be trusted.
- **`export` tool**: PDF conversion runs `wkhtmltopdf` without a shell. Every
  export output path goes through the same write gate as the file tools; a path
  outside the workspace, on a credential file or on a protected project path is
  refused.
- **`ocr` tool**: `extract_region` accepts integer coordinates only and crops
  with ImageMagick without a shell; Windows-native OCR passes the image path to
  PowerShell as an argument.
- **`/api/cloud/tasks`** requires the `tools:execute` (or `admin`) scope on
  every route: a cloud task runs a tool-using agent.
- **Cloud task `contextFiles`** must be inside the server workspace (real path)
  and must not be credential files; otherwise the request is refused with 400.
- **Cloud task `environment`** is never written into the server's
  `process.env`; a non-empty `environment` is refused with 400. The `/ws`
  endpoint reads `JWT_SECRET` once at startup instead of on every
  authentication.
- **Plan mode** recognises abbreviated long options (`sort --out=F`,
  `git log --out=F`, `date --se=…`…) the way GNU `getopt_long` and git do:
  they are no longer classified as read-only.
- **Dangling symlinks**: write validation follows a symlink whose target does
  not exist yet, so a repository-supplied link cannot redirect `create_file`,
  `apply_patch` or MCP `--allow-write` outside the workspace or onto `.git/`.
- **Archive extraction** checks every member destination with the file-tool
  write gate before extracting anything; one refused member aborts the whole
  extraction. Tar and zip archives containing link members are refused, and
  `archive create` writes only through the same gate.
- **Servers without authentication** (`buddy daemon`, `buddy server --no-auth`)
  refuse browser requests from other sites: a `Host` that is not the loopback
  (DNS rebinding), a foreign or `null` `Origin`, or a cross-site
  `Sec-Fetch-Site`. Non-browser local clients are unaffected. This header check
  replaces the CSRF token in that mode.
- **WebChat channel** binds `127.0.0.1` by default and refuses a network bind
  without `authToken`; its WebSocket and HTTP API refuse other sites' pages and
  foreign `Host` headers; `allowedUsers` applies to the identity declared by a
  token holder (the page asks for it), so the token remains the boundary.
- **Group, guild and channel messages** (Telegram, Discord, Slack and the
  other paired channels) are no longer approved by default: only a sender who
  is pairing-approved or on the channel's static allowlist reaches the agent;
  strangers are ignored without a reply.
- **Instruction-file imports** (`@` in CODEBUDDY.md, rules, AGENTS.md) and
  project instruction files themselves (CODEBUDDY.md, AGENTS.md, rules, docs,
  identity files) shipped as symlinks stay inside the repository unless
  the folder is trusted or the importing file is your own (`~/.codebuddy`,
  `~/.claude`); credential files are never imported.
  This includes the initial prompt's rules and documentation loaders,
  documentation reloads, `Knowledge.md`, `.codebuddy/knowledge/`, generated
  docs loaded as knowledge, and Moltbot intro file sources and configuration.
  The operator's built-in `~/.codebuddy/intro_hook.txt` remains available;
  naming an arbitrary project source `global-intro` grants no exemption.
  Moltbot configuration is read without backup/temporary-file recovery or
  automatic writes: an invalid JSON configuration is ignored with a warning.
  Automatic instruction loading always rejects credential paths, even when
  `CODEBUDDY_ALLOW_SECRET_FILE_READ` enables explicit file-tool reads.

## Safe research

Test only with accounts, machines, repositories, and peers you own or are
authorized to use. Minimize access to private data, stop once impact is proven,
and do not disrupt services or other users. Please allow a reasonable remediation
window before disclosure.

## User safety basics

- Keep confirmation prompts enabled unless you understand the consequences of
  the selected permission or YOLO mode.
- Constrain sandboxes and `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT` to the smallest
  practical workspace.
- Review commands and diffs before execution or commit.
- Store credentials in environment variables or supported secret references;
  never commit them to a repository.
- Treat transcripts, exported sessions, logs, and screenshots as potentially
  sensitive.
- Keep Code Buddy and its dependencies updated.

General bugs and feature requests belong in the public
[issue tracker](https://github.com/phuetz/code-buddy/issues). Security details do
not.
