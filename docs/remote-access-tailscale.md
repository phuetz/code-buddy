# Reach Code Buddy over Tailscale

Connect both devices to your tailnet. In every command below, replace
`192.0.2.10` (a documentation address) with the server's Tailscale IPv4
address. Use the IP itself, not an interface name.

Before starting, restrict TCP port 3000 on that device to the intended clients
in your tailnet access rules and host firewall. Check for broader grants that
already allow access. Keep the port off the public Internet. Anyone who can
reach it can read public endpoints such as `/api/health` and `/metrics`.
The public health routes `/api/health/stats` and `/api/health/version` expose
runtime details and counters. Requests to `/api/health/ready` and
`/api/health/dependencies` can make the server query the provider's
`/models` endpoint with its configured credentials.

## On the server

**Without `CODEBUDDY_OWNER_USER_ID`, every valid JWT counts as the host
owner.** Use that mode only for yourself. Even a token issued with
`--scopes sessions` can then read run histories (`/api/runs`), identity
files (`/api/identity`) and scheduled jobs (`/api/cron/jobs`). Other scope
checks still apply.

To separate users, set the owner's ID in the server environment before
startup and keep it set on every restart. Replace `operator` below with
your own ID. Use that same ID with `--user` for your own tokens. Give each
other person a distinct ID such as `demo`, without admin or fleet privileges.
Admins and devices identified as the owner retain owner access. With this
setup, the test user can list their own and shared sessions. The three
owner routes above return **403** for that user.

In a private Bash terminal, create a signing secret and mint a short-lived
token for the connection test. If you already manage a secret, load it into
`JWT_SECRET` instead of generating another one.

```bash
JWT_SECRET=$(node -p "require('node:crypto').randomBytes(32).toString('hex')") || exit 1
export JWT_SECRET
export CODEBUDDY_OWNER_USER_ID=operator
buddy token --user demo --ttl 15m --scopes sessions
buddy server --host 192.0.2.10 --port 3000
```

Keep this terminal open. Transfer only the JWT on the first output line
through a secure channel. Keep the signing secret on the server. Anyone with
it can mint tokens. Use the same secret for later starts and token creation
while those tokens should remain valid.

By default the server listens on `127.0.0.1:3000` unless `HOST` or `PORT`
overrides it. The flags above bind HTTP and WebSockets (`/ws` and `/desktop`) to the specified
address and port. Leave the optional second loopback listener off. Keep
authentication enabled. Never use `--no-auth` for remote access.

## On the other device

In Bash or zsh with curl 7.55.0 or later, run the first request without credentials. Expect **401**. Then paste
the JWT at the hidden prompt. Expect **200** with the token. These requests
discard the session list and bypass HTTP proxies.

```bash
url=http://192.0.2.10:3000/api/sessions
curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' "$url"
printf 'JWT: ' >&2
IFS= read -rs token
printf '\n' >&2
printf 'Authorization: Bearer %s\n' "$token" |
  curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' -H @- "$url"
unset token
```

A timeout calls for checking the address, access rules and firewall. A second
401 calls for checking expiry and the signing secret. HTTP here relies on
the private tunnel for transport protection. It does not provide TLS.

## Choose a token for normal use

Mint it on the server with the same `JWT_SECRET`. With the default `user`
role, tokens last **30 days** unless you specify `--ttl` or `--days`.
For an owner, the defaults of **either command** let the holder run the
server agent, use its tools and consume model quota with the server's
credentials. Use short lifetimes and keep tokens and PWA links private.

With `CODEBUDDY_OWNER_USER_ID` set, the `chat` scope no longer gives other
users the agent, its tools or the owner's data. It still opens the companion
chat on `/ws`, which calls the server's model and **consumes its quota**. To
prevent that spending, pass `--scopes` without `chat` or `peer:invoke`, for
example `--scopes sessions`.

Both commands grant `chat`, `chat:stream`, `sessions` and `tools`.

- `buddy token --user operator --ttl 15m` adds `approvals` for confirmation replies when the approval bridge is enabled.
- `buddy fleet token --user worker --ttl 15m`, without `--scopes`, adds `fleet:listen` and `peer:invoke` without `approvals`. Even with an owner configured, these scopes let a peer observe events and invoke remote operations that can consume model quota. Reserve them for trusted machines.

A nonempty `--scopes` list replaces all defaults. Grant only the scopes needed.
For peer connections, see the
[Fleet guide](fleet-guide.md).
