# Deployment Guide

How to run `buddy server` in production — systemd, Docker, Kubernetes,
reverse proxy, monitoring, and upgrades.

> **Scope.** This covers the HTTP/WebSocket API server (`buddy server`).
> For the multi-AI fleet specifics (peers, `peer.*` methods, autonomy
> daemon), see [`fleet-guide.md`](fleet-guide.md). For the API surface
> itself, see [`infrastructure.md`](infrastructure.md).

---

## What `buddy server` runs

One process, one port: an Express HTTP API plus the Gateway WebSocket
attached to the **same port** at path **`/ws`**.

```bash
export CODEBUDDY_OWNER_USER_ID=operator        # other JWT users are not the host owner
buddy server --port 3000 --host 0.0.0.0        # production: JWT enforced
buddy server --host 127.0.0.1 --port 3000 --no-auth  # isolated local development only
```

| Flag | Default | Notes |
|:-----|:--------|:------|
| `--port <port>` | `3000` | Also settable via `PORT` |
| `--host <host>` | `HOST`, else `127.0.0.1` | **Loopback by default since 2.3.0.** Exposing the server on the network is explicit: `--host 0.0.0.0` (or `HOST=0.0.0.0`), and then set `JWT_SECRET`. Prefer the specific private address for a fleet peer or mobile PWA. See [network and owner settings](remote-access-tailscale.md) |
| `CODEBUDDY_TRUSTED_PROXIES` | unset | csv of reverse-proxy addresses/subnets (or `loopback`). Only then is `X-Forwarded-For` honoured for `req.ip` and the rate limit; unset ⇒ the socket address is used |
| `--no-auth` | auth on | Disables JWT. Loopback only: on a non-loopback host (`0.0.0.0`, LAN, tailnet) the server **refuses to start** (`SERVER_UNAUTHENTICATED_NETWORK_BIND`) unless the service environment sets `CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK=true` — anonymous network callers would hold the `admin` scope on `/api/a2a` |

With JWT authentication, set `CODEBUDDY_OWNER_USER_ID` before sharing access.
Otherwise every valid JWT counts as the host owner, even with limited scopes.
Default user tokens can run the agent and tools and consume model quota.

Without JWT, being on the machine is the only credential:

- a web page is accepted only when the server itself served it. To let the page
  of another local program in, name it with its port:
  `CORS_ORIGINS=http://localhost:5173` (a port wildcard or `*` is not enough);
- **never put a TCP tunnel or a silent proxy in front of it** (`ssh -R`,
  `socat`, a port forward, a proxy that adds no `X-Forwarded-For`): the server
  sees a local connection and cannot tell that it comes from elsewhere.
  Enable authentication instead.

The mobile supervision pairing (`/api/mobile`) stays reserved to the machine
even with JWT. The second point applies to it too.

`buddy daemon start` launches its internal HTTP server without JWT on
`127.0.0.1` only. Remote clients must use an authenticated `buddy server`
with an explicit `--host` address.

**Fleet convention:** the chat/API server runs on `3000` and a second
instance acting as the fleet gateway runs on `3001`. They are separate
processes of the same binary, not two listeners in one process.

---

## Production checklist

1. **`JWT_SECRET` is mandatory.** With `NODE_ENV=production` and no
   `JWT_SECRET`, the server refuses to start (fail-closed). Generate one:
   `openssl rand -hex 32`.
2. **CORS is localhost-only by default.** Set `CORS_ORIGINS` to the
   exact origins of your clients. Avoid `*` in production.
   **CORS is not an access control.** An HTTP request from an unlisted
   origin still gets its normal response — measured: `200 OK`, body
   served, simply **without** the `Access-Control-Allow-Origin` header,
   which is what makes the *browser* refuse to hand the body to the
   calling page. An unlisted HTTP origin is **not a 403** — the server
   never refuses it — and a non-browser client (curl, a script, a fleet
   peer) is unaffected. Real access
   control is the JWT and the network — never the origin list. The
   WebSocket is the one surface that refuses server-side: an unlisted
   `Origin` is rejected at the handshake with `403 Forbidden origin`.
3. **Behind a proxy, configure trusted proxies explicitly** — the
   gateway is origin-hardened (GHSA-5wcw-8jjv-m286); client IPs are only
   read from `X-Forwarded-For` when the proxy is trusted.
4. **Rate limit** defaults to 100 req/min (`RATE_LIMIT_MAX`,
   `RATE_LIMIT_WINDOW` to tune).
5. **Fleet tool exposure is fail-closed.** `peer.tool.invoke` stays
   disabled until `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT` is set.
6. **Optional device pairing.** `CODEBUDDY_GATEWAY_REQUIRE_PAIRING=true`
   gates unknown WebSocket devices behind an approval queue
   (`buddy gateway-pairing pending|approve|reject|revoke`).
7. **Back up the project `.codebuddy/` before upgrading:**
   `buddy backup create` (verify with `buddy backup verify`). This
   archives the **current project's** `.codebuddy/`, not the home
   profile `~/.codebuddy`. Restore with `buddy backup restore <file>
   --confirm` (merge: extra files are kept).

---

## Environment variables

| Variable | Purpose |
|:---------|:--------|
| `NODE_ENV` | Set to `production` to enforce JWT + production behavior |
| `PORT` | Server port (overridden by `--port`) |
| `JWT_SECRET` | **Required in production.** HMAC secret for API/WS auth |
| `CORS_ORIGINS` | Comma-separated allowed origins (default: localhost only) |
| `RATE_LIMIT_MAX` / `RATE_LIMIT_WINDOW` | Rate limiting (default 100 req / 60 s) |
| `GROK_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY` | Provider credentials (set only what you use) |
| `OLLAMA_HOST` / `VLLM_BASE_URL` | Local/bundled provider endpoints |
| `CODEBUDDY_PEER_TOOL_WORKSPACE_ROOT` | Enables `peer.tool.invoke`; unset = disabled (fail-closed) |
| `CODEBUDDY_PEER_TOOL_ALLOWLIST` | CSV override of the default `view_file,list_directory,search` |
| `CODEBUDDY_PEER_SESSION_IDLE_MS` / `CODEBUDDY_PEER_MAX_DEPTH` / `CODEBUDDY_PEER_ROLE` | Fleet limits / anti-loop guards |
| `CODEBUDDY_FLEET_MAX_CONCURRENCY` | Peer capacity → utilization in heartbeats + backpressure |
| `CODEBUDDY_GATEWAY_REQUIRE_PAIRING` | `true` to require device pairing on the gateway WS |
| `SENTRY_DSN` / `OTEL_EXPORTER_OTLP_ENDPOINT` | Error reporting / OpenTelemetry export |
| `MAX_COST` | Session cost budget (USD) |

Keep secrets out of unit files — use an `EnvironmentFile` (systemd) or
secrets (Docker/K8s). A common layout is `~/.codebuddy/fleet.env` with
`0600` permissions.

---

## systemd

Tested in production on the always-on fleet hub. Two variants below —
prefer the **built** one (faster boot, no toolchain at runtime).

### From a build (recommended)

```bash
cd /opt/code-buddy && npm ci && npm run build
```

```ini
# /etc/systemd/system/codebuddy.service
[Unit]
Description=Code Buddy HTTP/WebSocket API server
Documentation=https://github.com/phuetz/code-buddy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=codebuddy
WorkingDirectory=/opt/code-buddy
EnvironmentFile=-/etc/codebuddy/server.env
Environment=NODE_ENV=production
ExecStart=/usr/bin/node dist/index.js server --port 3000 --host 127.0.0.1
Restart=on-failure
RestartSec=10
# Daily restart helps catch slow leaks before they accumulate.
RuntimeMaxSec=86400
# Hardening
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now codebuddy.service
journalctl -u codebuddy -f
```

### From source (tsx)

Useful on dev/staging boxes that track `main`. Note that systemd has no
inherited `PATH`. Adjust `/usr/local/bin` to your Node installation:

```ini
[Service]
WorkingDirectory=/home/youruser/code-buddy
EnvironmentFile=-/home/youruser/.codebuddy/fleet.env
Environment=PATH=/usr/local/bin:/usr/bin:/bin
Environment=CODEBUDDY_OWNER_USER_ID=operator
ExecStart=/usr/local/bin/npx tsx src/index.ts server --port 3001 --host 0.0.0.0
```

> `--no-auth` on a non-loopback host is refused at startup. If the listener
> is bound to a private overlay network (e.g. a Tailscale tailnet address,
> not `0.0.0.0`) whose ACL you control and you accept that every member of
> it holds the `admin` scope on `/api/a2a`, add
> `Environment=CODEBUDDY_ALLOW_UNAUTHENTICATED_NETWORK=true` to the unit.
> Switch to JWT before adding any out-of-ACL client.

---

## Docker

The repo ships a multi-stage [`Dockerfile`](../Dockerfile) (non-root
user `codebuddy`, healthcheck on `/api/health` built in, `EXPOSE 3000`).

```bash
# Build
docker build -t codebuddy:latest --target production .

# Run the server
docker run -d --name codebuddy \
  -p 3000:3000 \
  -e NODE_ENV=production \
  -e JWT_SECRET="$(openssl rand -hex 32)" \
  -e CODEBUDDY_OWNER_USER_ID=operator \
  -e GROK_API_KEY="$GROK_API_KEY" \
  -e CORS_ORIGINS="https://app.example.com" \
  -v codebuddy-data:/home/codebuddy/.codebuddy \
  codebuddy:latest server --port 3000 --host 0.0.0.0
```

Persist `/home/codebuddy/.codebuddy` — it holds the SQLite database,
sessions, memory, and peer-session state. Schema migrations run
automatically at startup (see Upgrades below).

Or use Compose — [`docker-compose.yml`](../docker-compose.yml) at the repo
root runs exactly this as a single `codebuddy` **server** service
(`restart: unless-stopped`, named volume on `/home/codebuddy/.codebuddy`,
`JWT_SECRET` required):

```bash
cp .env.example .env          # set JWT_SECRET, CODEBUDDY_OWNER_USER_ID + a provider key
docker compose up -d
```

See [`install.md`](install.md) for the full one-command / Docker / npm
install paths.

---

## Kubernetes

Ready-to-adapt manifests live in
[`deploy/kubernetes/`](../deploy/kubernetes/):

| File | Purpose |
|:-----|:--------|
| `deployment.yaml` | Single-replica Deployment, ports 3000/3001, env from ConfigMap + Secret |
| `service.yaml` | ClusterIP service |
| `ingress.yaml` | Ingress (adapt host + TLS) |
| `configmap.yaml` | Non-secret configuration |
| `secret.yaml.example` | Placeholder Secret (`JWT_SECRET`, provider API keys). Copy to `secret.yaml` before apply. |
| `rbac.yaml` | ServiceAccount |
| `kind-setup.sh` | Local kind cluster bootstrap for testing |

```bash
kubectl apply -f deploy/kubernetes/
kubectl rollout status deployment/codebuddy
```

Notes:

- Copy `secret.yaml.example` to `secret.yaml` and replace the placeholders
  (or use ExternalSecrets/SealedSecrets) before applying. `secret.yaml` stays
  out of Git.
- Keep `replicas: 1` unless you externalize state: the SQLite database
  and peer-session files are per-instance. Use a PVC mounted on
  `/home/codebuddy/.codebuddy`.
- Wire liveness/readiness probes to `GET /api/health`.

---

## Reverse proxy (nginx)

WebSocket upgrade must be forwarded for `/ws`:

```nginx
server {
  listen 443 ssl;
  server_name buddy.example.com;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }

  location /ws {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 3600s;   # long-lived gateway connections
  }
}
```

Remember to declare the proxy as trusted (see checklist §3) so client
IPs and origins are evaluated correctly. Keep the `X-Forwarded-For` lines: they
are also how the server knows that a request is not local. A TCP tunnel cannot
add them; do not expose `/api/mobile` through one.

---

## Health & monitoring

| Endpoint | Purpose |
|:---------|:--------|
| `GET /api/health` | Liveness + `apiHeartbeat` (30 s provider probe loop) |
| `GET /api/metrics` | Prometheus metrics |
| `GET /api/heartbeat/status` | Heartbeat detail (`?format=report` for Cowork-ready JSON) |
| `GET /api/daemon/status` | Autonomy daemon status (`?format=report`) |

Observability backends: collection is off until `/telemetry on`. Then set
`SENTRY_DSN` (errors) and/or `OTEL_EXPORTER_OTLP_ENDPOINT` (traces).
`DO_NOT_TRACK=1` disables collection even when the saved setting is on.
`buddy doctor` diagnoses a misbehaving install. For `buddy doctor --fix`, stop affected processes first.
[Automatic repairs can download an Ollama model and delete `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs).

---

## Upgrades

1. `buddy backup create` (and `buddy backup verify`) in each project
   whose `.codebuddy/` you need to keep. This is not a backup of
   `~/.codebuddy`.
2. Deploy the new version (rebuild image / `git pull && npm ci && npm
   run build` / `buddy update`).
3. Run `buddy doctor` in the service working directory. If you need
   `buddy doctor --fix`, stop affected processes first, including the service.
   [Automatic repairs can download an Ollama model and delete `.lock` and `.pid` files without confirmation](install.md#before-automatic-repairs).
4. Restart the service. **SQLite schema migrations run automatically at
   startup** — the manager walks `schema_version` up to the current
   `SCHEMA_VERSION` (covered end-to-end by
   `tests/database/migration-e2e.test.ts`).
5. If anything goes wrong: stop the service, `buddy backup restore
   <file> --confirm` (merge into the project `.codebuddy/`; extra files
   are kept), redeploy the previous version.
