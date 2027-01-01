# Install Code Buddy

Three ways in, fastest first. All of them land you at the same next step:
**`buddy onboard`** (guided setup) and **`buddy login`** (sign in with a ChatGPT
Plus/Pro subscription — OAuth, no API key).

| Path                                                                     | Best for                                | One line                                                                               |
| :----------------------------------------------------------------------- | :-------------------------------------- | :------------------------------------------------------------------------------------- |
| [1. One command](#1-one-command-curl--sh)                                | A laptop / workstation                  | `curl -fsSL https://raw.githubusercontent.com/phuetz/code-buddy/main/install.sh \| sh` |
| [2. Docker / VPS](#2-docker--vps-247)                                    | A server that runs 24/7                 | `docker compose up -d`                                                                 |
| [3. npm](#3-npm)                                                         | You already have Node ≥ 22.23.4         | `npm install -g @phuetz/code-buddy@latest`                                             |
| [4. From source](#4-from-source-linux-including-remote-desktop-sessions) | Newest features, Linux / remote desktop | `git clone … && npm install && npm run build && npm link`                              |

---

## 1. One command (`curl | sh`)

```sh
curl -fsSL https://raw.githubusercontent.com/phuetz/code-buddy/main/install.sh | sh
```

When downloading Node, the installer requires the Node distribution checksum manifest and a working SHA-256 tool; it stops before extraction if verification cannot be completed.

The installer ([`install.sh`](../install.sh)) is POSIX `sh`, idempotent, and
**never-destructive**:

- Detects your OS/arch (Linux/macOS, x64/arm64).
- Ensures **Node.js ≥ 22.23.4** — it uses your Node if it meets the full
  `22.23.4` minimum (and upgrades any older `~/.codebuddy/node` private copy),
  otherwise it downloads an official Node build into `~/.codebuddy/node`
  (checksum-verified, **no sudo**). It never replaces or removes an existing
  system Node.
- Installs the `@phuetz/code-buddy` package globally, falling back to a
  user-local npm prefix when the global one would need root — so it **never runs
  `sudo` behind your back**.
- Creates `~/.codebuddy/bin/buddy`, a package-relative launcher, and prepends
  that managed directory to your shell `PATH`. The wrapper contains no absolute
  source-checkout path, so an obsolete `~/.local/bin/buddy` cannot silently win
  after a reinstall. The adjacent `.code-buddy-package` symlink is relative and
  is refreshed idempotently whenever the installer runs.

Prefer to read before you run? Inspect the script first:

```sh
curl -fsSL https://raw.githubusercontent.com/phuetz/code-buddy/main/install.sh -o install.sh
less install.sh          # review
sh install.sh            # run
```

Useful overrides (all optional):

| Variable                     | Default        | Purpose                                                              |
| :--------------------------- | :------------- | :------------------------------------------------------------------- |
| `CODEBUDDY_NODE_VERSION`     | `22.23.4`      | Node version fetched when a private copy is needed                   |
| `CODEBUDDY_HOME`             | `~/.codebuddy` | Where a private Node / npm prefix is placed                          |
| `CODEBUDDY_MIN_NODE_VERSION` | `22.23.4`      | Minimum acceptable Node version (`CODEBUDDY_MIN_NODE_MAJOR` fallback) |

> **Windows:** use **WSL2** (then follow the Linux path above), or the [npm path](#3-npm).

Then:

```sh
buddy onboard     # guided setup — pick a model, keys optional
buddy login       # ChatGPT Plus/Pro OAuth   (or: buddy login xai)
buddy             # start chatting
```

If `buddy` ever resolves to an older manual wrapper, run the one-command
installer again, open a new shell, and check `command -v buddy`. It should print
`~/.codebuddy/bin/buddy`; the installer never edits or deletes the older file.

---

## 2. Docker / VPS (24/7)

The isolated, always-on path — ideal for a VPS. Runs `buddy server` (HTTP API +
WebSocket gateway) as a **non-root** container with a persistent volume for your
config, credentials, and memory, and restarts on reboot.

### Compose (recommended)

```sh
git clone https://github.com/phuetz/code-buddy.git
cd code-buddy

cp .env.example .env
# Edit .env: set JWT_SECRET (openssl rand -hex 32), CODEBUDDY_OWNER_USER_ID=operator
# and at least one provider key.

docker compose up -d          # build + start, restart:unless-stopped
docker compose logs -f        # follow logs
curl http://localhost:3000/api/health
```

`docker-compose.yml` defines a single `codebuddy` service:

- **Non-root** user `codebuddy` (see [`Dockerfile`](../Dockerfile)).
- Port **3000** — HTTP API + WebSocket on the same port (path `/ws`).
- Named volume **`codebuddy-data`** mounted at `/home/codebuddy/.codebuddy` —
  holds the SQLite DB, sessions, memory, credentials, peer-session state.
  It survives `docker compose down`.
- `JWT_SECRET` is **required** (the server refuses to start in production
  without it — compose errors out early with a clear message).
- Set `CODEBUDDY_OWNER_USER_ID` too: this service listens on the network, and
  without an owner every valid JWT counts as the host owner
  ([details](remote-access-tailscale.md#on-the-server)).
- Secrets come from `.env` / the environment — **never baked into the image**.

### Plain `docker run`

```sh
docker build -t codebuddy:latest --target production .

docker run -d --name codebuddy \
  --restart unless-stopped \
  -p 3000:3000 \
  -e NODE_ENV=production \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e CODEBUDDY_OWNER_USER_ID=operator \
  -e GROK_API_KEY="$GROK_API_KEY" \
  -e CORS_ORIGINS="https://app.example.com" \
  -v codebuddy-data:/home/codebuddy/.codebuddy \
  codebuddy:latest server --port 3000 --host 0.0.0.0
```

One-off CLI in a container (no server):

```sh
docker run --rm -it \
  -v codebuddy-data:/home/codebuddy/.codebuddy \
  codebuddy:latest --prompt "explain this repo"
```

> **Security note.** Expose the server behind a reverse proxy with TLS; keep
> `JWT_SECRET` set, lock `CORS_ORIGINS` to your real client origins (never `*`),
> and never run `--no-auth` on a public network. Full production checklist:
> [`deployment.md`](deployment.md).

To use the ChatGPT subscription login inside the container, run `buddy login` in an
interactive shell (`docker compose exec codebuddy buddy login`) — the OAuth
tokens persist in the mounted volume.

---

## 3. npm

If `node --version` prints **v22.23.4 or newer**:

```sh
npm install -g @phuetz/code-buddy@latest
buddy onboard
```

The package name is scoped: install `@phuetz/code-buddy`, not the unscoped
`code-buddy` name. This source tree is **2.4.1**; npm `@latest` installs
the latest published release. Confirm the installed package
version, attested source revision, binary provenance, and any guide discrepancy
with `buddy --version` and `buddy runtime status`.
The 2.4.1 tarball is approximately 12 MB, excluding dependencies.
The npm `preinstall` check exits with status 1 and reports the required minimum
when Node.js is older than 22.23.4. At launch, `buddy` stops on Node.js majors below 22.

From source (newest features):

```sh
git clone https://github.com/phuetz/code-buddy.git
cd code-buddy
npm install
npm run build
npm link            # exposes `buddy` globally
```

> **Requirements:** Node.js **≥ 22.23.4** for both the CLI and the **Cowork** desktop app
> (`package.json` and `cowork/package.json` declare `engines.node: >=22.23.4`; Node 18 and 20
> are end-of-life and not supported). For source builds we recommend Node 24.24.0 or later in the 24.x series.
> `buddy doctor` issues a security warning below 22.24.0 on Node 22 and 24.24.0 on Node 24.
> The **Cowork desktop app** also requires a C++ toolchain for native modules (`better-sqlite3`).
> Run **`buddy doctor`** anytime to check your environment. For repairs, [read the precautions first](#before-automatic-repairs).

### Optional features (installed on demand)

A few capabilities rely on packages that npm does **not** install with Code
Buddy (optional peer dependencies), because their published dependency chains
carry high-severity advisories. Without them, the tool answers with the exact
install command instead of failing on a missing module.

| Feature | Package | Install next to a global Code Buddy |
| :------ | :------ | :---------------------------------- |
| Browser operator (`browser_operator`) and the Browserbase smoke run | `@browserbasehq/stagehand` 3.x | `npm install -g "@browserbasehq/stagehand@^3.6.0"` |
| PPTX output of `generate_document` | `pptxgenjs` 4.x | `npm install -g "pptxgenjs@^4.0.1"` |
| In-process GGUF inference | `node-llama-cpp` 3.x | `npm install -g "node-llama-cpp@^3.14.5"` |

Install into the same npm prefix as Code Buddy: if the one-command installer
fell back to its user-local prefix, add `--prefix ~/.codebuddy/npm-global`
(`$CODEBUDDY_HOME/npm-global`). For a local, non-global install, drop `-g`.

What installing them brings back: Stagehand 3 needs Node `^20.19.0` or
`>=22.12.0` and pulls `undici` 5 and `@fastify/busboy` 2 through the `ai` 5 SDK
(`npm audit`: high); PptxGenJS 4.0.1 declares `image-size` 1.x (`npm audit`:
high) but never loads it. Stagehand 4 (Node ≥ 22.18, new API) is not supported
yet. The Cowork desktop app and the Docker image ship Stagehand and PptxGenJS
themselves (with the repository overrides, so without these advisories).

---

## 4. From source (Linux, including remote-desktop sessions)

Verified 2026-08-23 on Ubuntu under an xrdp/MATE session. Everything lives in your own account, no sudo.

```bash
# Node 24 via nvm (don't rely on the distro Node)
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash && exec bash -l
nvm install 24 && nvm alias default 24

git clone --depth 1 https://github.com/phuetz/code-buddy.git ~/code-buddy && cd ~/code-buddy
npm install --no-audit --no-fund
npm run build && npm link            # exposes the `buddy` command
buddy --version && buddy doctor      # expect 0 errors (warnings without a provider are normal)
buddy login                          # or: export NVIDIA_API_KEY=… + a [profiles.nvidia] entry, or a local Ollama
buddy try                            # coding demonstration; duration depends on the model
```

### Ripgrep download blocked during `npm ci`

The `@vscode/ripgrep` install script downloads a platform binary from GitHub.
If that request returns HTTP 403, install `rg` through your operating system
(for example `sudo apt-get install ripgrep` or `brew install ripgrep`) and check
that `rg --version` works on `PATH`. Then, from the source checkout, run:

```bash
npm ci --ignore-scripts --no-audit --no-fund
npm run build
npm link                 # expose `buddy`, or use `node dist/index.js`
```

Code Buddy can select the system `rg` when the bundled binary is unavailable.
`--ignore-scripts` also skips **all** dependency install scripts, including
native add-ons; functions requiring those binaries may remain unavailable.
It also skips the workspace `prepare` script. The root `npm run build` compiles
`companion-core` first. If you typecheck before building, generate its types
with `npm --workspace=@phuetz/companion-core run build` before `npm run typecheck`.
The text-only CLI defers semantic indexing until a search requests it; image
features and local embeddings can still fail without their native modules.
Use a normal installation after GitHub access is restored if you need them.
This workaround was reported for an HTTP 403; it is not a substitute for a
successful native-module installation on every platform.

Desktop GUI (Cowork) from a source checkout:

```bash
buddy install-gui                    # source checkout only: Cowork deps, Electron check, rebuild, build:vite; rc≠0 on any failure
cd cowork && npm run build:vite && npm run rebuild   # same steps by hand
NODE_ENV=production ./node_modules/electron/dist/electron ./dist-electron/main/index.js
```

`npm run build:vite` runs `vite build` with an 8 GiB Node heap limit; with Node's default limit the build can stop
with `JavaScript heap out of memory`. Plan for about 6 GB of free RAM.
On Ubuntu 24.04, AppArmor can restrict unprivileged user namespaces needed by
Electron. Build Cowork with `cd cowork && npm ci && npm run build`, then install
the generated Debian package with `sudo apt install ./release/*.deb`. Its
post-install script installs a profile for the root-owned binary at
`/opt/Code Buddy Cowork/code-buddy-cowork` and loads it when AppArmor is active.
Launch `code-buddy-cowork` normally. Installing the package and loading its
profile require administrator privileges; the AppImage's temporary mount path
does not use this fixed-path profile. Do not turn off Chromium's sandbox or the
system-wide user namespace restriction. Update a source checkout with
`git pull --ff-only && npm install && npm run build` (+ `cd cowork && npm run build:vite`).

## Editor integrations

The [JetBrains plugin](../jetbrains-plugin/build.gradle.kts) is a demo for IntelliJ platform builds 241–243. The repository includes a [VS Code scaffold](../src/ide/vscode-extension.ts). Code Buddy ships no packaged VS Code extension.

## First run — free, no env var to edit

Whichever path you took, the fastest way in is one command after a free
provider is available:

```sh
buddy try            # coding demo — uses Ollama or signed-in ChatGPT and
                     # proves the configured provider works.
```

Without a ChatGPT login or reachable Ollama, `buddy try` exits quickly with
the exact setup commands; it does not require an API key or make up an offline
model response.

To make it your default, either sign in with a subscription or let the wizard
configure a local model — **no API key, no environment variable**:

```sh
buddy onboard        # guided: auto-detects your machine, offers the free path
                     # when available, and writes the config for you
buddy login          # ChatGPT Plus/Pro OAuth, no API key
buddy                # start chatting
```

Have [Ollama](https://ollama.ai) installed? `buddy onboard` detects the running
server, offers to pull a small coding model if you have none, and saves the
choice — you never touch `OLLAMA_HOST`. Not sure you're ready?
Run `buddy doctor` to inspect readiness.

### Before automatic repairs

Stop affected processes first. In 2.4.1, `buddy doctor --fix` runs all offered
repairs **without confirmation**. It can select an installed Ollama model or
download one when the list is empty. It also deletes `.lock` and `.pid` files
last modified more than one hour ago in `.codebuddy/`, `.codebuddy/daemon/`
and `.codebuddy/sessions/` under the current directory. It does not check
whether the process is still running. If a service uses this directory,
stop it before repairs and restart it afterwards.

See [Getting Started](getting-started.md) for headless mode, sessions, and
typical workflows, and [Deployment](deployment.md) for running the server in
production.
