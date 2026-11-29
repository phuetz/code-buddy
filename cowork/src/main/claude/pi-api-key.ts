import type { AppConfig } from '../config/config-store';
import { loadCoreModule } from '../utils/core-loader';

/** Resolve the subscription sentinel through the existing core auth lifecycle.
 * Never pass `oauth-chatgpt` as a bearer token or create a second OAuth store.
 */
export async function resolvePiApiKey(
  config: Pick<AppConfig, 'provider' | 'apiKey'>
): Promise<string | undefined> {
  const apiKey = config.apiKey?.trim();
  if (config.provider !== 'chatgpt' || (apiKey && apiKey !== 'oauth-chatgpt')) {
    return apiKey || undefined;
  }
  const core = await loadCoreModule<{
    getChatGptAuth(): Promise<{ access_token: string } | null>;
  }>('providers/codex-oauth.js');
  const auth = await core?.getChatGptAuth();
  if (!auth?.access_token) {
    throw new Error('[AUTH_ERROR] ChatGPT authentication unavailable. Sign in to ChatGPT in Settings, then retry.');
  }
  return auth.access_token;
}
