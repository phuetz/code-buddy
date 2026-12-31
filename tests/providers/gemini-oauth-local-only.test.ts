import { afterEach, expect, it, vi } from 'vitest';

const refresh = vi.hoisted(() => vi.fn(async () => ({ token: 'fixture' })));
vi.mock('google-auth-library', () => ({
  OAuth2Client: class { credentials = {}; setCredentials(): void {} getAccessToken = refresh; },
}));
vi.mock('../../src/utils/atomic-write.js', async original => ({
  ...await original<typeof import('../../src/utils/atomic-write.js')>(),
  readJsonAtomic: async () => ({ refresh_token: 'fixture' }),
  writeJsonAtomic: async () => undefined,
}));

import { getGeminiOauthTokens } from '../../src/providers/gemini-oauth.js';

afterEach(() => { vi.unstubAllEnvs(); refresh.mockClear(); });

it('does not refresh a stored Gemini token in local-only mode', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  await expect(getGeminiOauthTokens()).rejects.toThrow(/Local-only/);
  expect(refresh).not.toHaveBeenCalled();
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  await getGeminiOauthTokens();
  expect(refresh).toHaveBeenCalledOnce();
});
