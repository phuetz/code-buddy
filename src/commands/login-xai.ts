import { modelFetch } from '../providers/model-egress.js';
/**
 * Shared xAI subscription login used by `buddy login xai` and `/login xai`.
 * The browser step and the token exchange live in `src/providers/xai-oauth.ts`.
 */

import { MODEL_DEFAULTS } from '../config/model-fallbacks.js';

/** Names accepted by `buddy login` and `/login` for the xAI subscription. */
export const XAI_LOGIN_PROVIDER_NAMES = ['xai', 'grok', 'xai-oauth'] as const;

export const XAI_LOGIN_FAILED = 'xai-login-failed';

export function isXaiLoginProvider(name: string): boolean {
  return (XAI_LOGIN_PROVIDER_NAMES as readonly string[]).includes(name.trim().toLowerCase());
}

export interface XaiLoginIo {
  stdout: (message: string) => void;
  error: (message: string) => void;
  /** Completes a login already started in the browser. */
  code?: string;
  /** Interactive paste. Omitted in a session, where the code is the next argument. */
  readCode?: () => Promise<string>;
  /**
   * Model used for the one-token inference probe. The CLI passes its historical
   * default so that path stays stable; otherwise the catalog default is used.
   */
  probeModel?: string;
}

function fail(io: XaiLoginIo, message: string): never {
  io.error(message);
  const error = new Error(message) as Error & { code: string };
  error.code = XAI_LOGIN_FAILED;
  throw error;
}

async function finishLogin(
  io: XaiLoginIo,
  auth: { email?: string; expires_in_seconds?: number },
  authFilePath: string,
  withTtl: boolean,
): Promise<void> {
  io.stdout('✅ Authenticated with xAI');
  if (auth.email) io.stdout(`   Account:   ${auth.email}`);
  if (withTtl && typeof auth.expires_in_seconds === 'number') {
    io.stdout(`   Token TTL: ~${Math.round(auth.expires_in_seconds / 60)} min`);
  }
  io.stdout(`   Tokens stored at: ${authFilePath}`);
  await probeXaiInference(io);
}

/**
 * One tiny call so the user learns whether the subscription includes inference.
 * Failures are reported and do not undo a login that already stored tokens.
 */
export async function probeXaiInference(io: XaiLoginIo): Promise<void> {
  const { getValidXaiAccessToken, XAI_OAUTH_BASE_URL } = await import('../providers/xai-oauth.js');
  io.stdout('\nVerifying inference access (api.x.ai) ...');
  const token = await getValidXaiAccessToken();
  if (!token) {
    io.error('❌ Could not load a valid token after login.');
    return;
  }
  const probeModel = io.probeModel?.trim() || process.env.GROK_MODEL?.trim() || MODEL_DEFAULTS.xai;
  try {
    const res = await modelFetch(`${XAI_OAUTH_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        model: probeModel,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hi' }],
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) {
      io.stdout('✅ Inference access confirmed — your subscription works in Code Buddy.');
      io.stdout(`   Try: buddy --model ${probeModel} -p "hello"   (or just \`buddy\`)`);
    } else if (res.status === 401 || res.status === 403) {
      const body = await res.text().catch(() => '');
      io.error(
        `⚠️ Login succeeded, but api.x.ai returned ${res.status} — your subscription may not include API inference.`,
      );
      if (body) io.error(`   Detail: ${body.slice(0, 200)}`);
      io.error('   You can still use Grok with a metered API key: set XAI_API_KEY.');
    } else {
      const body = await res.text().catch(() => '');
      io.error(`⚠️ Probe returned ${res.status} (model "${probeModel}"?): ${body.slice(0, 200)}`);
    }
  } catch (err) {
    io.error(`⚠️ Probe call failed (network?): ${err instanceof Error ? err.message : String(err)}`);
    io.stdout('   Tokens are stored; try `buddy -p "hello"`.');
  }
}

/**
 * xAI / Grok subscription login. Two steps so a non-interactive shell can
 * finish later with a code: step 1 opens the browser, step 2 exchanges it.
 */
export async function loginXai(io: XaiLoginIo): Promise<void> {
  const xai = await import('../providers/xai-oauth.js');

  if (io.code) {
    try {
      const auth = await xai.completeLogin(io.code);
      await finishLogin(io, auth, xai.getXaiAuthFilePath(), true);
    } catch (err) {
      if ((err as { code?: string }).code === XAI_LOGIN_FAILED) throw err;
      fail(io, `❌ Login failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return;
  }

  io.stdout('🔐 xAI / Grok login');
  let authorizeUrl: string;
  try {
    ({ authorizeUrl } = await xai.beginLogin());
  } catch (err) {
    return fail(io, `❌ Could not start login: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const openModule = await import('open');
    await openModule.default(authorizeUrl);
    io.stdout('Opening your browser to authorize Code Buddy with your xAI / SuperGrok plan ...');
  } catch {
    /* browser open is best-effort — the URL below is the manual path */
  }
  io.stdout(`\nIf your browser didn't open, visit this URL:\n${authorizeUrl}\n`);
  io.stdout('xAI shows an authorization CODE in the page. Copy it, then run:');
  io.stdout('   buddy login xai --code <PASTE_THE_CODE>\n');

  if (!io.readCode) return;
  const answer = await io.readCode();
  if (!answer.trim()) return;
  try {
    const auth = await xai.completeLogin(answer);
    await finishLogin(io, auth, xai.getXaiAuthFilePath(), false);
  } catch (err) {
    if ((err as { code?: string }).code === XAI_LOGIN_FAILED) throw err;
    fail(io, `❌ Login failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
