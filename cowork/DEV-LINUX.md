# Cowork dev on Linux

The default `npm run build` script in `cowork/` was built around the
macOS/Windows ship path: it downloads a standalone Node, then a
standalone Python runtime, then runs WSL/Lima sandbox agents through
their build chain, then `electron-builder` to package an installer.
On Linux these steps either fail or are useless for iterative
development. This guide is the lighter loop.

## One-time setup

```bash
cd /path/to/code-buddy
# Node.js >= 22.23.4 is required for Cowork and the root CLI alike (engines.node).
npm install                                                            # root deps
(cd cowork && npm install)                                             # cowork deps
npx tsc -p .                                                           # compile core into ./dist/

# Rebuild Cowork's better-sqlite3 for Electron's Node ABI.
# Required after any `npm install` in cowork/ that touches native deps.
# Do not pass npm's --runtime/--target/--disturl: npm 11 treats those as
# unknown CLI config and rebuilds for Node instead of Electron.
(cd cowork && npm run rebuild)
```

If Cowork can't find `dist-electron/` after these steps, ensure the
`vite-plugin-electron` postinstall ran by re-running
`(cd cowork && npm run build:vite)`.

## Iterative dev loop

Skip the heavy `npm run build` and run only the Vite step with
`npm run build:vite`. It produces `dist-electron/main`,
`dist-electron/preload`, and `dist/` in ~30 s without touching Python or
sandbox agents. The script runs `vite build` with an 8 GiB Node heap limit:
under Node's default limit (2240 MiB measured on a 16 GiB Linux session) the
main-process bundle stops with `JavaScript heap out of memory`. Peak memory
measured at about 5.2 GB, so plan for about 6 GB of free RAM.

```bash
cd cowork
npm run build:vite

# Local X11 (typical desktop). Headless / no DISPLAY: wrap with xvfb-run -a
# and do not point DISPLAY at another user's session.
NODE_ENV=production \
  ./node_modules/electron/dist/electron \
  --no-sandbox --disable-gpu \
  ./dist-electron/main/index.js
```

`buddy gui` (from the repo root, after `npm run build`) passes `--no-sandbox --disable-gpu` on Linux. A headless smoke:

```bash
xvfb-run -a node dist/index.js gui
```

Flags:
- `--no-sandbox` — skip the chrome-sandbox suid setup (would otherwise
  abort on a fresh `node_modules/electron/`).
- `--disable-gpu` — avoid GL context probing in xrdp / VNC sessions.
- `DISPLAY=:0` — local X server. xrdp users typically run on
  `:10.0` instead.

To keep Chromium's sandbox, run `CODEBUDDY_COWORK_SANDBOX=true ./launch-cowork.sh`.
On Ubuntu 23.10+ (`kernel.apparmor_restrict_unprivileged_userns=1`),
`scripts/linux-userns-preflight.sh` first checks for an AppArmor profile that grants
`userns` to the Electron binary, or a root-owned setuid `chrome-sandbox`. If neither
exists, the launcher stops with exit code 3 and prints the admin commands: install the
Debian package, which installs `/etc/apparmor.d/code-buddy-cowork`, or make the dev
`chrome-sandbox` setuid root. It never falls back to `--no-sandbox`. Without the
variable, the launcher behaves exactly as before.

For headless smoke tests via CDP:

```bash
DISPLAY=:0 NODE_ENV=production \
  ./node_modules/electron/dist/electron \
  --no-sandbox --disable-gpu \
  --remote-debugging-port=9222 \
  ./dist-electron/main/index.js &

curl -s http://localhost:9222/json | jq -r '.[] | select(.type=="page") | .webSocketDebuggerUrl'
# → ws://localhost:9222/devtools/page/<id>
# Use a small ws client (e.g. `ws` package + a 30-line CDP eval helper) to
# Runtime.evaluate JS into the renderer.
```

## Debugging the embedded engine

Cowork's main process loads the Code Buddy core engine from
`<repo>/dist/desktop/codebuddy-engine-adapter.js` via dynamic ESM
import. Four resolution layers, narrow → broad
(`cowork/src/main/engine/embedded-mode.ts`):

1. **`CODEBUDDY_ENGINE_PATH` env override** — used verbatim when set.
   Example: `CODEBUDDY_ENGINE_PATH=~/code-buddy/dist`
2. **Packaged mode** — `<install>/resources/dist/`.
3. **Dev (from bundle)** — `import.meta.url` of the main bundle, then
   `<bundleDir>/../../../dist/`. Stable regardless of how Electron was
   invoked (direct binary launch, `buddy gui`, etc.). This is the
   layer that fires under the manual launch documented in this guide.
4. **Dev (from appPath)** — `app.getAppPath() + '/../dist'`. Fallback
   when the bundle dir isn't available (rare — unit tests, custom
   entry points).

The startup log shows which layer was used:

```
[Main] Resolving Code Buddy engine: layer=dev-from-bundle path=~/code-buddy/dist
```

### Symptom — pi-coding-agent runner is used instead of the engine

If you see this near the top of the log:

```
[Main] Code Buddy engine not present at /<…>/dist/desktop/codebuddy-engine-adapter.js (layer=<layer>). Falling back to pi-coding-agent runner.
[Runtime] Using pi-coding-agent runner (engine not loaded)
```

…the resolver pointed correctly but the file isn't there. Two fixes:

- **Build the core**: `npx tsc -p .` at the repo root. The dev loop
  in this guide rebuilds `cowork/dist-electron/` only — the parent
  CLI compilation lives at the root and produces `<repo>/dist/`.
  Re-run after pulling.
- **Override the path** when launching electron manually (i.e. you
  bypassed `buddy gui` / `npm run dev`):

  ```bash
  CODEBUDDY_ENGINE_PATH=~/code-buddy/dist \
  DISPLAY=:0 NODE_ENV=production \
    ./cowork/node_modules/electron/dist/electron \
    --no-sandbox --disable-gpu \
    ./cowork/dist-electron/main/index.js
  ```

### What the fallback gives up

The pi-coding-agent runner is functional for chat but misses what
Phase 11 wired through the engine adapter: MCP runtime sync, model
hot-swap, agent LRU cache, skills hot-reload, Tool Policy / Lifecycle
Hooks / Smart Compaction / `node.*` RPC. If you're testing these
features, make sure `[Runtime] Using Code Buddy engine (embedded)`
shows in the log instead.

## Verifying the embedded server

Click the power button (⏻) in the titlebar, then:

```bash
curl -s http://127.0.0.1:3000/api/health | jq
```

Expected: `status: 'ok'`, `database: 'ok'` (after the
`registerBuiltinTools` and DatabaseManager init), `api: 'ok'` if a
provider env var is set or `OPENAI_BASE_URL` points at loopback,
`apiHeartbeat.status: 'ok'` after ~5 s (live monitor pings the
provider).

If you see `database: 'error'`, the most common causes are:
- `better-sqlite3` ABI mismatch (run electron-rebuild as above).
- `JWT_SECRET` not set in production (the bridge mints one
  automatically since commit `cc2d2260`).
- A previous `buddy serve` lingering on port 3000 (`ss -tlnp | grep
  ':3000'`).

## Debugging the renderer

In Cowork, hit `Ctrl+Shift+I` to open DevTools. The store is exposed
on `window.useAppStore` (see `cowork/src/renderer/store/index.ts`),
so:

```js
useAppStore.getState().sessions.length
useAppStore.getState().sessionStates[useAppStore.getState().activeSessionId]
useAppStore.getState().pendingApprovals
```

Many Zustand actions are also accessible — handy for forcing state
when chasing a UI bug.

## Common gotchas on Linux

| Symptom | Cause | Fix |
| ------- | ----- | --- |
| `Cannot find package '@phuetz/ai-providers'` | leftover import of the old sibling package | not required: commit `5757b197` inlined it under `src/providers/_shared/` |
| `chrome-sandbox` SUID error | first `npm install` | use `--no-sandbox` flag |
| Electron freezes on boot | xrdp without `--disable-gpu` | always set the flag in dev |
| `prepare:python:all HTTP 504` | GitHub releases API rate limit | skip — use `npm run build:vite` instead of `npm run build` |
| `JavaScript heap out of memory` during `vite build` | Vite ran under Node's default heap limit | use `npm run build:vite` (8 GiB heap limit) |
| `port 3000 already in use` | another server owns the port | choose a free port; stop a process only if you started it and retained its PID |
| `mainWindow=false` log on every event | regression of the dual-mainWindow bug | run electron with `--enable-logging`; if the log shows up, `setMainWindow()` is missing somewhere — see `ARCHITECTURE.md` |
