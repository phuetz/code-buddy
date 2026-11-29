import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../../src/providers/codex-oauth.js', async original => ({
  ...await original<typeof import('../../src/providers/codex-oauth.js')>(),
  hasCodexCredentials: () => true,
  getChatGptAuth: async () => ({ access_token: 'test-only', is_fedramp: false }),
}));
import { CodeBuddyClient, CHATGPT_OAUTH_SENTINEL } from '../../src/codebuddy/client.js';
import { recordProviderFailure, getProviderHealthEntry, recordProviderSuccess } from '../../src/providers/provider-health.js';

afterEach(() => { recordProviderSuccess('chatgpt'); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
it.each([false, true])('clears stale outage after successful OAuth call (stream=%s)', async stream => {
  vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', 'false');
  vi.stubEnv('CODEBUDDY_LLM_FAILOVER', 'false');
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request) => {
    if (!String(url).endsWith('/responses')) return new Response(JSON.stringify({ models: [{ slug: 'gpt-6-sol', priority: 0 }] }));
    return new Response([
      { type: 'response.output_text.delta', delta: 'OK' },
      { type: 'response.completed', response: { model: 'gpt-6-sol', usage: { input_tokens: 12, output_tokens: 2 } } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  }));
  recordProviderFailure('chatgpt', 'unreachable', { message: 'old failure' });
  expect(getProviderHealthEntry('chatgpt')).toBeDefined();
  const client = new CodeBuddyClient(CHATGPT_OAUTH_SENTINEL, 'gpt-6-sol');
  if (stream) { for await (const chunk of client.chatStream([{ role: 'user', content: 'OK' }])) expect(chunk).toBeDefined(); }
  else expect((await client.chat([{ role: 'user', content: 'OK' }])).choices[0]?.message.content).toBe('OK');
  expect(getProviderHealthEntry('chatgpt')).toBeUndefined();
});
