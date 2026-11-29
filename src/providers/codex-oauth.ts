/**
 * ChatGPT Codex OAuth — Authorization Code + PKCE flow.
 *
 * Aligned with OpenAI Codex CLI Rust upstream (`openai/codex` @
 * `codex-rs/login/`). The same flow OpenAI's official CLI uses:
 *
 *  1. Generate a 64-byte random `code_verifier`, base64url-encoded.
 *  2. SHA-256 it → `code_challenge` (S256).
 *  3. Spin up a callback HTTP server on `127.0.0.1` and `::1`, port `1455` (fallback `1457`).
 *  4. Open `https://auth.openai.com/oauth/authorize?...` in the browser.
 *     The user is already signed in to ChatGPT — one click.
 *  5. Browser redirects to `http://localhost:<port>/auth/callback?code=...`.
 *  6. Server exchanges the code (form-encoded) for `{id_token, access_token,
 *     refresh_token}` against `https://auth.openai.com/oauth/token`.
 *  7. Tokens land on disk under `~/.codebuddy/codex-auth.json`.
 *
 * The access_token grants access to the **ChatGPT Codex Responses backend**
 * (`chatgpt.com/backend-api/codex/responses`), NOT the standard OpenAI
 * `/v1/chat/completions` API. See `provider-chatgpt-responses.ts` for the
 * client side.
 *
 * Token refresh uses a JSON body (asymmetry vs the auth_code exchange,
 * which is form-encoded — this is upstream's contract, mirrored here).
 */

import type { RequestListener, Server } from 'node:http';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { logger } from '../utils/logger.js';
import { readJsonAtomicSync, writeJsonAtomicSync } from '../utils/atomic-write.js';

/** OpenAI's public OAuth client id for the Codex CLI. Not a secret —
 *  identifies the application to the IdP, paired with PKCE for security.
 *  Same constant as `openai/codex`. */
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

/** OAuth issuer — both authorize and token endpoints live under here. */
const ISSUER = 'https://auth.openai.com';

/**
 * Token endpoint base. `CODEBUDDY_CHATGPT_OAUTH_ISSUER` exists only so tests
 * can point the refresh at a local fake server; it is honoured for loopback
 * URLs only, so a stray variable can never send a refresh token off-host.
 */
function tokenIssuer(): string {
  const override = process.env.CODEBUDDY_CHATGPT_OAUTH_ISSUER;
  if (!override) return ISSUER;
  try {
    const url = new URL(override);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if ((url.protocol === 'http:' || url.protocol === 'https:')
      && (host === '127.0.0.1' || host === 'localhost' || host === '::1')) {
      return override.replace(/\/+$/, '');
    }
  } catch { /* fall through */ }
  logger.warn('CODEBUDDY_CHATGPT_OAUTH_ISSUER ignored: only loopback URLs are accepted');
  return ISSUER;
}

/** How long a refresh waits for another process holding the refresh lock. */
const REFRESH_LOCK_WAIT_MS = 45_000;
/** A lock older than this is considered abandoned (crashed holder). */
const REFRESH_LOCK_STALE_MS = 90_000;

/** Hard ceiling on the token exchange/refresh fetches so a stalled IdP can't
 *  hang an inline refresh (runs on the first chat call when tokens are stale). */
const OAUTH_TOKEN_TIMEOUT_MS = 30_000;

/** Primary callback port. Must match OpenAI's allow-list of registered
 *  redirect URIs for the Codex CLI client_id. */
const CALLBACK_PORT = 1455;
/** Fallback when 1455 is busy (e.g. another Codex/Code Buddy session). */
const FALLBACK_CALLBACK_PORT = 1457;

/** Telemetry identifier OpenAI's IdP uses to recognize Codex CLI traffic. */
const ORIGINATOR = 'codex_cli_rs';

/** OAuth scopes — `offline_access` enables refresh_token issuance.
 *  `api.connectors.*` are required by the ChatGPT backend (harmless to
 *  request even when only calling the Responses API). */
const SCOPES =
  'openid profile email offline_access api.connectors.read api.connectors.invoke';

/** Refresh threshold: re-fetch tokens when last_refresh is older than this. */
const TOKEN_REFRESH_AGE_MS = 60 * 60 * 1000; // 1 hour

/** Coalesce in-process refreshes so a burst of concurrent 401s cannot spend
 * the same rotating refresh token more than once. */
let refreshAuthInFlight: Promise<ChatGptAuth | null> | null = null;

/** Why the last ChatGPT refresh failed — never contains token material. */
export type ChatGptRefreshFailureKind =
  | 'http'
  | 'network'
  | 'timeout'
  | 'invalid-response'
  | 'save-failed'
  | 'no-refresh-token';

export interface ChatGptRefreshFailure {
  kind: ChatGptRefreshFailureKind;
  /** HTTP status of the token endpoint, when it answered. */
  status?: number;
  /** OAuth error code (`invalid_grant`, `refresh_token_reused`…) or errno. */
  code?: string;
  /** Short, sanitized human detail (long token-like strings redacted). */
  detail?: string;
  /** Temporary failure (network, timeout, 429, 5xx): no re-login needed. */
  transient: boolean;
  at: string;
}

export class ChatGptRefreshError extends Error {
  constructor(readonly failure: Omit<ChatGptRefreshFailure, 'at'>) {
    super(describeChatGptRefreshFailure({ ...failure, at: '' }));
    this.name = 'ChatGptRefreshError';
  }
}

let lastRefreshFailure: ChatGptRefreshFailure | null = null;

/** Last refresh failure in this process, or null after a success. */
export function getLastChatGptRefreshFailure(): ChatGptRefreshFailure | null {
  return lastRefreshFailure;
}

/** Redact anything that could be a token and bound the length. */
function sanitizeOauthText(text: string): string {
  return text
    .replace(/[A-Za-z0-9_-]{20,}(?:\.[A-Za-z0-9_-]+)*/g, '[redacted]')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function safeCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : undefined;
}

/** Parse an OAuth error body (RFC 6749 or OpenAI `{error:{code,message}}`). */
function parseOauthErrorBody(body: string): { code?: string; detail?: string } {
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    const err = json.error;
    if (typeof err === 'string') {
      const description = json.error_description;
      return {
        code: safeCode(err),
        ...(typeof description === 'string' ? { detail: sanitizeOauthText(description) } : {}),
      };
    }
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>;
      const message = e.message;
      return {
        code: safeCode(e.code) ?? safeCode(e.type),
        ...(typeof message === 'string' ? { detail: sanitizeOauthText(message) } : {}),
      };
    }
  } catch { /* not JSON */ }
  const text = sanitizeOauthText(body);
  return text ? { detail: text } : {};
}

/** Classify a fetch() rejection without leaking its payload. */
function classifyFetchError(err: unknown): ChatGptRefreshError {
  const name = err instanceof Error ? err.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new ChatGptRefreshError({
      kind: 'timeout',
      detail: `no answer within ${OAUTH_TOKEN_TIMEOUT_MS / 1000} s`,
      transient: true,
    });
  }
  const cause = err instanceof Error ? (err as Error & { cause?: unknown }).cause : undefined;
  const causeCode = cause && typeof cause === 'object'
    ? safeCode((cause as { code?: unknown }).code) : undefined;
  return new ChatGptRefreshError({
    kind: 'network',
    ...(causeCode ? { code: causeCode } : {}),
    detail: sanitizeOauthText(err instanceof Error ? err.message : String(err)),
    transient: true,
  });
}

/** One line, token-free, saying what went wrong and what to do. */
export function describeChatGptRefreshFailure(f: ChatGptRefreshFailure): string {
  const extra = [f.code, f.detail].filter(Boolean).join(' — ');
  const suffix = extra ? ` (${extra})` : '';
  switch (f.kind) {
    case 'http':
      if (f.status !== undefined && (f.status === 429 || f.status >= 500)) {
        return `OpenAI token endpoint unavailable (HTTP ${f.status})${suffix}. Try again later; no re-login needed.`;
      }
      return `OpenAI refused the refresh token (HTTP ${f.status ?? '?'})${suffix}: it was already used, expired or revoked. Run \`buddy login\` again.`;
    case 'network':
      return `Network error reaching the OpenAI token endpoint${suffix}. Check connectivity; no re-login needed.`;
    case 'timeout':
      return `The OpenAI token endpoint did not answer${suffix}. Try again later; no re-login needed.`;
    case 'invalid-response':
      return `Unexpected answer from the OpenAI token endpoint${suffix}. Try again later; if it persists, run \`buddy login\`.`;
    case 'save-failed':
      return `The refreshed tokens could not be saved${suffix}. Check permissions and disk space of ~/.codebuddy, then run \`buddy login\`.`;
    case 'no-refresh-token':
      return 'The credentials file has no refresh token. Run `buddy login` again.';
  }
}

function recordRefreshFailure(err: unknown): void {
  const failure: Omit<ChatGptRefreshFailure, 'at'> = err instanceof ChatGptRefreshError
    ? err.failure
    : {
      kind: 'invalid-response',
      detail: sanitizeOauthText(err instanceof Error ? `${err.name}: ${err.message}` : String(err)),
      transient: false,
    };
  lastRefreshFailure = { ...failure, at: new Date().toISOString() };
  // Status, OAuth code and a sanitized detail only — never a token or a raw body.
  logger.error('ChatGPT token refresh failed', {
    kind: failure.kind,
    ...(failure.status !== undefined ? { status: failure.status } : {}),
    ...(failure.code ? { code: failure.code } : {}),
    ...(failure.detail ? { detail: failure.detail } : {}),
    transient: failure.transient,
  });
}

/** Seconds-since-epoch `exp` of a JWT access token, if decodable. */
function accessTokenStillValid(accessToken: string, marginMs = 60_000): boolean {
  try {
    const payload = accessToken.split('.')[1];
    if (!payload) return false;
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as { exp?: unknown };
    return typeof claims.exp === 'number' && claims.exp * 1000 > Date.now() + marginMs;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Cross-process refresh lock. The IdP rotates the refresh token on every
 * use: two Code Buddy processes (server + CLI) refreshing the same stale
 * token at once make the second one present an already-used token, which
 * OpenAI answers with `refresh_token_reused` and may revoke the session.
 * Holding a lock and re-reading the file after acquiring it lets the second
 * process pick up the tokens the first one just saved.
 */
async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const lockPath = `${AUTH_FILE_PATH}.refresh.lock`;
  const deadline = Date.now() + REFRESH_LOCK_WAIT_MS;
  let fd: number | null = null;
  try {
    fs.mkdirSync(path.dirname(AUTH_FILE_PATH), { recursive: true, mode: 0o700 });
  } catch { /* the open below reports the real problem */ }
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        logger.warn('ChatGPT refresh lock unavailable; refreshing without it', {
          code: (err as NodeJS.ErrnoException).code,
        });
        break;
      }
      try {
        if (Date.now() - fs.statSync(lockPath).mtimeMs > REFRESH_LOCK_STALE_MS) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue; // released between open and stat
      }
      if (Date.now() > deadline) {
        logger.warn('ChatGPT refresh lock still held by another process; refreshing anyway');
        break;
      }
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try { fs.rmSync(lockPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

const AUTH_FILE_PATH = path.join(os.homedir(), '.codebuddy', 'codex-auth.json');
const CODEX_CLI_AUTH_PATH = path.join(os.homedir(), '.codex', 'auth.json');

/** Token bundle returned by `https://auth.openai.com/oauth/token`. */
interface OauthTokens {
  id_token: string;
  access_token: string;
  refresh_token: string;
  account_id?: string;
}

/** Persistent file format. */
interface CodexAuthDotJson {
  /** Optional API key co-storage (back-compat with `oauth` sentinel). */
  OPENAI_API_KEY?: string;
  tokens?: OauthTokens;
  last_refresh?: string;
}

/**
 * Authentication material the Codex Responses backend expects.
 *
 * The access token alone is not enough: the backend wants the ChatGPT
 * account id (header `ChatGPT-Account-ID`) and a FedRAMP marker
 * (`X-OpenAI-Fedramp`) when the account is enrolled.
 */
export interface ChatGptAuth {
  access_token: string;
  account_id?: string;
  email?: string;
  plan_type?: string;
  is_fedramp: boolean;
}

// ─────────────────────────────────────────────────────────────────────
// Storage
// ─────────────────────────────────────────────────────────────────────

function loadAuthFile(allowCliFallback = true): CodexAuthDotJson | null {
  try {
    const primary = readJsonAtomicSync<CodexAuthDotJson | null>(AUTH_FILE_PATH, null);
    if (primary?.tokens?.access_token) return primary;
    if (allowCliFallback && fs.existsSync(CODEX_CLI_AUTH_PATH)) {
      const fallback = readJsonAtomicSync<CodexAuthDotJson | null>(CODEX_CLI_AUTH_PATH, null);
      if (fallback?.tokens?.access_token) return fallback;
    }
    return primary;
  } catch (err) {
    logger.error('Error reading codex-auth.json', err instanceof Error ? err : { error: String(err) });
    return null;
  }
}

function saveAuthFile(auth: CodexAuthDotJson): void {
  try {
    writeJsonAtomicSync(AUTH_FILE_PATH, auth, { mode: 0o600 });
  } catch {
    // A successful exchange is not a successful login until tokens survive
    // a restart. Never return freshly rotated tokens as if they were saved.
    throw new Error(
      'Could not save ChatGPT credentials. Check file permissions and available disk space, then run `buddy login` again.',
    );
  }
}

/** Remove cached tokens. `/logout chatgpt` calls this. */
export function clearCodexCredentials(): void {
  try {
    if (fs.existsSync(AUTH_FILE_PATH)) {
      fs.unlinkSync(AUTH_FILE_PATH);
    }
  } catch (err) {
    logger.error('Error clearing codex credentials', err instanceof Error ? err : { error: String(err) });
  }
}

/** Whether a non-empty auth file exists. Used by `src/index.ts` for
 *  provider auto-detection (no token loading, just file presence). */
export function hasCodexCredentials(): boolean {
  try {
    const parsed = readJsonAtomicSync<CodexAuthDotJson | null>(AUTH_FILE_PATH, null);
    if (parsed?.tokens?.access_token) return true;
    if (fs.existsSync(CODEX_CLI_AUTH_PATH)) {
      const fallback = readJsonAtomicSync<CodexAuthDotJson | null>(CODEX_CLI_AUTH_PATH, null);
      return Boolean(fallback?.tokens?.access_token);
    }
    return false;
  } catch {
    return false;
  }
}

/** Absolute path to the auth file. Exposed for doctor / debug. */
export function getCodexAuthFilePath(): string {
  return AUTH_FILE_PATH;
}

// ─────────────────────────────────────────────────────────────────────
// PKCE
// ─────────────────────────────────────────────────────────────────────

function base64URLEncode(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

interface PkceCodes {
  code_verifier: string;
  code_challenge: string;
}

/** Generate a fresh PKCE pair. **64 bytes** of entropy to match the
 *  upstream Codex CLI (RFC 7636 only requires 32; 64 is safer and
 *  preserves byte-for-byte compatibility with OpenAI's reference). */
function generatePkce(): PkceCodes {
  const verifierBuffer = crypto.randomBytes(64);
  const code_verifier = base64URLEncode(verifierBuffer);
  const challengeHash = crypto
    .createHash('sha256')
    .update(code_verifier)
    .digest();
  const code_challenge = base64URLEncode(challengeHash);
  return { code_verifier, code_challenge };
}

function randomState(): string {
  return base64URLEncode(crypto.randomBytes(32));
}

// ─────────────────────────────────────────────────────────────────────
// JWT id_token claim extraction
// ─────────────────────────────────────────────────────────────────────

interface IdTokenClaims {
  // Top-level OIDC claim (sometimes present).
  email?: string;
  // OpenAI namespaced claims — the ChatGPT account metadata lives here.
  ['https://api.openai.com/auth']?: {
    chatgpt_account_id?: string;
    chatgpt_user_id?: string;
    chatgpt_plan_type?: string;
    chatgpt_account_is_fedramp?: boolean;
  };
  ['https://api.openai.com/profile']?: {
    email?: string;
  };
}

/** Decode the JWT payload (no signature verification — the IdP already
 *  vouched for it; we just extract claims). Returns null on malformed
 *  tokens. */
function decodeIdTokenClaims(idToken: string): IdTokenClaims | null {
  try {
    const parts = idToken.split('.');
    const payload = parts[1];
    if (payload === undefined) return null;
    const padded = payload + '==='.slice((payload.length + 3) % 4);
    const json = Buffer.from(padded.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(
      'utf-8'
    );
    return JSON.parse(json) as IdTokenClaims;
  } catch {
    return null;
  }
}

function chatGptAuthFromTokens(tokens: OauthTokens): ChatGptAuth {
  const claims = decodeIdTokenClaims(tokens.id_token);
  const authClaims = claims?.['https://api.openai.com/auth'];
  const profileClaims = claims?.['https://api.openai.com/profile'];

  return {
    access_token: tokens.access_token,
    account_id: tokens.account_id ?? authClaims?.chatgpt_account_id,
    email: profileClaims?.email ?? claims?.email,
    plan_type: authClaims?.chatgpt_plan_type,
    is_fedramp: authClaims?.chatgpt_account_is_fedramp ?? false,
  };
}

// ─────────────────────────────────────────────────────────────────────
// Token endpoint calls
// ─────────────────────────────────────────────────────────────────────

/** Exchange the authorization code for the bearer-token bundle.
 *  `application/x-www-form-urlencoded` body — the IdP rejects JSON here. */
async function exchangeCodeForTokens(
  code: string,
  codeVerifier: string,
  redirectUri: string
): Promise<OauthTokens> {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    client_id: CLIENT_ID,
    code_verifier: codeVerifier,
  });

  const response = await fetch(`${tokenIssuer()}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
    // Bound the network await so a stalled IdP can't hang the caller indefinitely.
    signal: AbortSignal.timeout(OAUTH_TOKEN_TIMEOUT_MS),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Token exchange failed (${response.status}): ${sanitizeOauthText(body)}`);
  }
  return (await response.json()) as OauthTokens;
}

/** Refresh the access_token. **JSON body** here (NOT form-encoded), per
 *  OpenAI's contract. The IdP rotates the refresh_token on every call,
 *  so we always overwrite both. */
async function refreshTokens(refreshToken: string): Promise<OauthTokens> {
  let response: Response;
  try {
    response = await fetch(`${tokenIssuer()}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
      }),
      // A stale-token refresh runs inline on the first chat call; bound it so a
      // stalled IdP surfaces as a timeout error instead of an indefinite hang.
      signal: AbortSignal.timeout(OAUTH_TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw classifyFetchError(err);
  }

  const body = await response.text().catch(() => '');
  if (!response.ok) {
    throw new ChatGptRefreshError({
      kind: 'http',
      status: response.status,
      ...parseOauthErrorBody(body),
      transient: response.status === 429 || response.status >= 500,
    });
  }
  let parsed: Partial<OauthTokens>;
  try {
    parsed = JSON.parse(body) as Partial<OauthTokens>;
  } catch {
    throw new ChatGptRefreshError({
      kind: 'invalid-response',
      status: response.status,
      detail: `not JSON (${response.headers.get('content-type') ?? 'no content-type'})`,
      transient: true,
    });
  }
  if (!parsed || typeof parsed.access_token !== 'string' || !parsed.access_token) {
    throw new ChatGptRefreshError({
      kind: 'invalid-response',
      status: response.status,
      detail: 'no access_token in the answer',
      transient: true,
    });
  }
  return parsed as OauthTokens;
}

// ─────────────────────────────────────────────────────────────────────
// Authorize URL construction
// ─────────────────────────────────────────────────────────────────────

function buildAuthorizeUrl(
  redirectUri: string,
  codeChallenge: string,
  state: string
): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: SCOPES,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    state,
    originator: ORIGINATOR,
  });
  return `${ISSUER}/oauth/authorize?${params.toString()}`;
}

// Exported only for tests — not part of the stable public API.
// Note: bindCallbackServer / pingCancelEndpoint defined below — re-exposed
// at the bottom of the file so the test object stays a single source.
function __getTestExports() {
  return {
    buildAuthorizeUrl,
    generatePkce,
    decodeIdTokenClaims,
    chatGptAuthFromTokens,
    pingCancelEndpoint,
    bindCallbackServer,
    tryBindOnce,
    CLIENT_ID,
    SCOPES,
    ORIGINATOR,
  };
}

export const __test = new Proxy({} as ReturnType<typeof __getTestExports>, {
  get(_target, prop) {
    return __getTestExports()[prop as keyof ReturnType<typeof __getTestExports>];
  },
});

// ─────────────────────────────────────────────────────────────────────
// Callback server
// ─────────────────────────────────────────────────────────────────────

/**
 * Best-effort reclaim of an older Codex login server bound to `port`.
 * Sends `/cancel?if_idle=1` without a secret: current servers refuse it
 * (409 while active, otherwise 403); only older servers may accept it.
 * If nothing is listening (= clean state), the fetch fails
 * silently and we proceed with the bind. 500ms timeout so we don't hang
 * on unrelated processes that might hold the port for unrelated reasons.
 */
async function pingCancelEndpoint(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/cancel?if_idle=1`, {
      method: 'GET',
      signal: AbortSignal.timeout(500),
    });
    // Seul un 200 est notre zombie qui se ferme. Un autre processus
    // (404, délai) ne libérera pas le port : inutile d'attendre.
    return response.ok;
  } catch {
    return false;
  }
}

async function tryBindOnce(
  port: number,
  handler: RequestListener,
  host = '127.0.0.1',
): Promise<Server> {
  const { createServer } = await import('node:http');
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
  return server;
}

const isAddrInUse = (err: unknown): boolean =>
  (err as NodeJS.ErrnoException).code === 'EADDRINUSE';

async function bindCallbackServer(
  ports: number[],
  handler: RequestListener
): Promise<{ port: number; close: () => void }> {
  // Reclaim a compatible older server on the primary port. Current servers
  // require their attempt secret, so this attempt uses the fallback port.
  const primaryPort = ports[0];
  const cancelled = primaryPort !== undefined && await pingCancelEndpoint(primaryPort);

  for (let i = 0; i < ports.length; i++) {
    const port = ports[i];
    if (port === undefined) continue;
    const isPrimary = i === 0;
    // Après un vrai /cancel, le close() est déjà demandé : on réessaie
    // au prochain tour d'événement, sans attente fixe de 200 ms.
    // Un port tenu par un autre processus ne se libère pas : un essai suffit.
    const maxAttempts = isPrimary && cancelled ? 10 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const server = await tryBindOnce(port, handler);
        let ipv6Server: Server | undefined;
        try {
          // Keep the registered localhost redirect reachable when the browser
          // resolves it to ::1. Never bind a wildcard network interface.
          ipv6Server = await tryBindOnce(port, handler, '::1');
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'EAFNOSUPPORT' && code !== 'EADDRNOTAVAIL') {
            server.close();
            throw err;
          }
          // IPv6 is disabled on this host; the IPv4 loopback still works.
        }
        return {
          port,
          close: () => {
            try { server.close(); } finally { ipv6Server?.close(); }
          },
        };
      } catch (err) {
        if (isAddrInUse(err)) {
          if (attempt + 1 < maxAttempts) {
            await new Promise((r) => setImmediate(r));
            continue;
          }
          break;
        }
        throw err;
      }
    }
  }
  throw new Error(
    `Callback ports ${ports.join(', ')} are all unavailable. ` +
      `Close any other Codex/ChatGPT login session and retry.`
  );
}

// ─────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────

/**
 * Run the interactive login flow: spin a callback server, open the
 * browser, wait for the redirect, exchange the code, persist the tokens.
 *
 * Returns the parsed `ChatGptAuth` so callers can show the user their
 * email/plan immediately. Throws on failure / timeout (5 minutes).
 */
export function loginInteractive(openUrl?: (url: string) => void | Promise<void>): Promise<ChatGptAuth> {
  const pkce = generatePkce();
  const state = randomState();

  return new Promise<ChatGptAuth>((resolve, reject) => {
    let closeCallbackServer: (() => void) | null = null;
    let timeoutHandle: NodeJS.Timeout | null = null;
    let actualPort = CALLBACK_PORT;
    let finished = false;

    const cleanup = () => {
      finished = true;
      if (timeoutHandle) clearTimeout(timeoutHandle);
      if (closeCallbackServer) {
        try { closeCallbackServer(); } catch { /* ignore */ }
      }
    };

    const requestHandler: RequestListener = async (req, res) => {
      try {
        const url = new URL(req.url || '', `http://localhost:${actualPort}`);

        // A competing login may reclaim an abandoned callback server, but
        // must never interrupt an active attempt (including token exchange).
        // The random, per-attempt OAuth state also authenticates cancellation.
        // Keep it in a header, never in a cancellation URL or a log.
        // Reject browser-origin requests and DNS-rebinding hosts before any
        // state change; Node's local reclaim request sends neither Origin
        // nor Sec-Fetch-Site and uses the exact loopback host and port.
        if (url.pathname === '/cancel') {
          const host = req.headers.host;
          if ((host !== `localhost:${actualPort}` && host !== `127.0.0.1:${actualPort}`)
            || req.headers.origin !== undefined
            || req.headers['sec-fetch-site'] === 'cross-site') {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('Cancellation is only available to local CLI instances.');
            return;
          }
          if (url.searchParams.get('if_idle') === '1' && !finished) {
            res.writeHead(409, { 'Content-Type': 'text/plain' });
            res.end('Login is active; use another callback port.');
            return;
          }
          const supplied = Buffer.from(req.headers.authorization ?? '');
          const expected = Buffer.from(`Bearer ${state}`);
          if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
            res.writeHead(403, { 'Content-Type': 'text/plain' });
            res.end('Cancellation requires the login attempt secret.');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('cancelled');
          cleanup();
          reject(new Error('Login cancelled by another instance'));
          return;
        }

        if (url.pathname !== '/auth/callback') {
          res.writeHead(404);
          res.end('Not found');
          return;
        }

        const host = req.headers.host;
        if (host !== `localhost:${actualPort}` && host !== `127.0.0.1:${actualPort}`) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('OAuth callback requires the local host and port.');
          return;
        }

        const error = url.searchParams.get('error');
        if (error) {
          // Error redirects must echo state too (RFC 6749 §4.1.2.1).
          // An unsolicited callback must not end the active login attempt.
          if (url.searchParams.get('state') !== state) {
            res.writeHead(400, { 'Content-Type': 'text/html' });
            res.end(errorHtml('Réponse invalide', 'state manquant/invalide'));
            return;
          }
          const safeError = sanitizeOauthText(error);
          const description = url.searchParams.get('error_description');
          const detail = description === null ? safeError : sanitizeOauthText(description);
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end(errorHtml('OpenAI a refusé la connexion', detail));
          cleanup();
          reject(new Error(`OAuth provider error: ${detail}`));
          return;
        }

        const code = url.searchParams.get('code');
        const returnedState = url.searchParams.get('state');

        if (!code || returnedState !== state) {
          res.writeHead(400, { 'Content-Type': 'text/html' });
          res.end(errorHtml('Réponse invalide', 'code ou state manquant/invalide'));
          return;
        }

        const redirectUri = `http://localhost:${actualPort}/auth/callback`;
        const tokens = await exchangeCodeForTokens(code, pkce.code_verifier, redirectUri);
        if (finished) {
          // Cancellation/timeout may happen while the issuer is responding.
          // A late response must not replace credentials after the UI has ended.
          res.writeHead(410, { 'Content-Type': 'text/plain' });
          res.end('Login is no longer active. Run buddy login again.');
          return;
        }

        const authFile: CodexAuthDotJson = {
          tokens,
          last_refresh: new Date().toISOString(),
        };
        saveAuthFile(authFile);

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(successHtml());

        cleanup();
        resolve(chatGptAuthFromTokens(tokens));
      } catch (err) {
        try {
          res.writeHead(500, { 'Content-Type': 'text/html' });
          res.end(errorHtml("Échec de l'échange de jetons", sanitizeOauthText(String(err))));
        } catch { /* ignore */ }
        cleanup();
        reject(err);
      }
    };

    bindCallbackServer([CALLBACK_PORT, FALLBACK_CALLBACK_PORT], requestHandler)
      .then(async ({ close, port }) => {
        closeCallbackServer = close;
        actualPort = port;

        const redirectUri = `http://localhost:${port}/auth/callback`;
        const authUrl = buildAuthorizeUrl(redirectUri, pkce.code_challenge, state);

        // 5-minute timeout — forgotten browser tab shouldn't leak the server.
        timeoutHandle = setTimeout(() => {
          cleanup();
          reject(new Error('Login timed out after 5 minutes'));
        }, 5 * 60 * 1000);

        const failOpen = (detail?: unknown) => {
          cleanup();
          const reason = detail instanceof Error ? detail.message : '';
          reject(new Error(
            `Couldn't open a browser${reason ? ` (${reason})` : ''}. `
            + 'ChatGPT login needs a browser. Use `buddy onboard` for a local model.',
          ));
        };

        // Open the browser. If that fails, reject immediately — waiting
        // five minutes for a callback that cannot arrive is a hang.
        if (openUrl) {
          try {
            const res = openUrl(authUrl);
            if (res instanceof Promise) {
              res.catch(failOpen);
            }
          } catch (err) {
            failOpen(err);
          }
        } else {
          const { default: open } = await import('open');
          open(authUrl).catch(failOpen);
        }
      })
      .catch(reject);
  });
}

/**
 * Returns the current ChatGptAuth (with claims), refreshing the access
 * token if `last_refresh` is older than 1 hour. Returns `null` when no
 * credentials are on disk yet — caller should run `loginInteractive()`.
 */
export async function getChatGptAuth(): Promise<ChatGptAuth | null> {
  const owned = loadAuthFile(false);
  const file = owned?.tokens?.access_token ? owned : loadAuthFile();
  if (!file?.tokens?.access_token) return null;

  // Borrowed CLI credentials are read-only: only their owner may rotate them.
  if (!owned?.tokens?.access_token) return chatGptAuthFromTokens(file.tokens);

  const lastRefreshMs = file.last_refresh
    ? new Date(file.last_refresh).getTime()
    : 0;
  const ageMs = Date.now() - lastRefreshMs;

  if (ageMs > TOKEN_REFRESH_AGE_MS) {
    const refreshed = await refreshChatGptAuth();
    if (refreshed) return refreshed;
    // A routine (age-based) refresh that failed for a temporary reason must
    // not lock the user out while the current access token is still valid.
    if (lastRefreshFailure?.transient && accessTokenStillValid(file.tokens.access_token)) {
      logger.warn('ChatGPT token refresh postponed; current access token still valid');
      return chatGptAuthFromTokens(file.tokens);
    }
    return null;
  }

  return chatGptAuthFromTokens(file.tokens);
}

/**
 * Force an OAuth refresh even when `last_refresh` is recent.
 *
 * A 401 is authoritative: simply calling `getChatGptAuth()` used to reload
 * the same <1-hour-old access token and retry it unchanged. Responses
 * providers must call this function for their single 401 recovery attempt.
 *
 * On failure returns null and records the cause, readable through
 * `getLastChatGptRefreshFailure()`.
 */
export async function refreshChatGptAuth(): Promise<ChatGptAuth | null> {
  if (refreshAuthInFlight) return refreshAuthInFlight;

  refreshAuthInFlight = (async () => {
    const observed = loadAuthFile(false)?.tokens?.refresh_token;
    if (!observed) {
      recordRefreshFailure(new ChatGptRefreshError({ kind: 'no-refresh-token', transient: false }));
      return null;
    }

    return withRefreshLock(async () => {
      // Re-read under the lock: another process may have rotated the token.
      const file = loadAuthFile(false);
      const current = file?.tokens;
      if (!current?.refresh_token) {
        recordRefreshFailure(new ChatGptRefreshError({ kind: 'no-refresh-token', transient: false }));
        return null;
      }
      if (current.refresh_token !== observed && current.access_token) {
        lastRefreshFailure = null;
        return chatGptAuthFromTokens(current);
      }

      try {
        const refreshed = await refreshTokens(current.refresh_token);
        const updated: CodexAuthDotJson = {
          ...file,
          tokens: {
            ...current,
            ...refreshed,
          },
          last_refresh: new Date().toISOString(),
        };
        try {
          saveAuthFile(updated);
        } catch (err) {
          throw new ChatGptRefreshError({
            kind: 'save-failed',
            detail: sanitizeOauthText(err instanceof Error ? err.message : String(err)),
            transient: false,
          });
        }
        lastRefreshFailure = null;
        return chatGptAuthFromTokens(updated.tokens!);
      } catch (err) {
        recordRefreshFailure(err);
        return null;
      }
    });
  })().finally(() => {
    refreshAuthInFlight = null;
  });

  return refreshAuthInFlight;
}

/**
 * @deprecated Use `getChatGptAuth()` (returns the full auth bundle) or
 *   `loginInteractive()` (forces a new login). Kept for back-compat with
 *   `src/providers/openai-provider.ts:41` which still treats the token
 *   as a plain API key.
 */
export async function getCodexOauthTokens(forceLogin = false): Promise<string | null> {
  if (forceLogin) {
    const auth = await loginInteractive();
    return auth.access_token;
  }
  const auth = await getChatGptAuth();
  return auth?.access_token ?? null;
}

// ─────────────────────────────────────────────────────────────────────
// Browser response pages
// ─────────────────────────────────────────────────────────────────────

function htmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function successHtml(): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Code Buddy — Connecté</title>
<style>body{font-family:system-ui;background:#0a0a0a;color:#e5e5e5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#171717;border:1px solid #262626;border-radius:12px;padding:32px 40px;max-width:420px;text-align:center}
h1{font-size:18px;margin:0 0 8px;color:#a7f3d0}
p{margin:0;font-size:14px;color:#a3a3a3;line-height:1.5}</style>
</head><body><div class="card"><h1>✅ Authentifié à ChatGPT</h1>
<p>Tu peux fermer cet onglet et retourner dans Code Buddy — ton jeton est stocké.</p>
<script>setTimeout(() => window.close(), 1200)</script>
</div></body></html>`;
}

function errorHtml(title: string, detail: string): string {
  return `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>Code Buddy — Erreur OAuth</title>
<style>body{font-family:system-ui;background:#0a0a0a;color:#e5e5e5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#171717;border:1px solid #7f1d1d;border-radius:12px;padding:32px 40px;max-width:520px}
h1{font-size:18px;margin:0 0 12px;color:#fca5a5}
pre{margin:0;font-size:12px;color:#a3a3a3;white-space:pre-wrap;word-break:break-word}</style>
</head><body><div class="card"><h1>${htmlEscape(title)}</h1><pre>${htmlEscape(detail)}</pre></div></body></html>`;
}
