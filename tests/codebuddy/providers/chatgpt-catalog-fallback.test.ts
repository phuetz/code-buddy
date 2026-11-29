import { expect, it, vi } from 'vitest';
import { CHATGPT_OAUTH_SENTINEL, CodeBuddyClient } from '../../../src/codebuddy/client.js';
import { ChatGptResponsesProvider, resolveCodexModel } from '../../../src/codebuddy/providers/provider-chatgpt-responses.js';
import { logger } from '../../../src/utils/logger.js';

const CHATGPT_OAUTH_BASE_URL = 'https://chatgpt.com/backend-api/codex';

it('announces a catalog substitution before sending the request', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    'data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } },
  ));
  const provider = new ChatGptResponsesProvider({
    model: 'gpt-5.5', defaultMaxTokens: 1000,
    authProvider: async () => ({ access_token: 'fixture', is_fedramp: false }),
    modelCatalogProvider: async () => ({ fetchedAt: 0, models: [{
      slug: 'gpt-6-sol', priority: 0, supportedReasoningEfforts: [], useResponsesLite: false,
    }] }),
  });
  try {
    for await (const _ of provider.chatStream([{ role: 'user', content: 'OK' }], [])) { /* drain */ }
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).model).toBe('gpt-6-sol');
    expect(provider.getEffectiveModel()).toBe('gpt-6-sol');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"gpt-5.5" absent du catalogue ChatGPT ; repli sur "gpt-6-sol"'));
  } finally { vi.restoreAllMocks(); }
});

it('respects an explicit -m model absent from the offline list and catalog instead of replacing it', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    'data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } },
  ));
  const provider = new ChatGptResponsesProvider({
    model: 'gpt-6.9-unlisted',
    explicitModel: true,
    defaultMaxTokens: 1000,
    authProvider: async () => ({ access_token: 'fixture', is_fedramp: false }),
    modelCatalogProvider: async () => ({ fetchedAt: 0, models: [{
      slug: 'gpt-6-sol', priority: 0, supportedReasoningEfforts: [], useResponsesLite: false,
    }] }),
  });
  try {
    for await (const _ of provider.chatStream([{ role: 'user', content: 'OK' }], [])) { /* drain */ }
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).model).toBe('gpt-6.9-unlisted');
    expect(provider.getEffectiveModel()).toBe('gpt-6.9-unlisted');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gpt-6.9-unlisted'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gpt-6-sol'));
  } finally { vi.restoreAllMocks(); }
});

it('does not auto-fallback when the backend rejects an explicit -m model and names the model and catalog', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    JSON.stringify({ error: { code: 'model_not_supported', message: 'not supported' } }),
    { status: 400 },
  ));
  const provider = new ChatGptResponsesProvider({
    model: 'gpt-6.9-unlisted',
    explicitModel: true,
    defaultMaxTokens: 1000,
    authProvider: async () => ({ access_token: 'fixture', is_fedramp: false }),
    modelCatalogProvider: async () => ({ fetchedAt: 0, models: [{
      slug: 'gpt-6.2-sol', priority: 0, supportedReasoningEfforts: [], useResponsesLite: false,
    }] }),
  });
  try {
    await expect(async () => {
      for await (const _ of provider.chatStream([{ role: 'user', content: 'OK' }], [])) { /* drain */ }
    }).rejects.toThrow(/gpt-6\.9-unlisted[\s\S]*gpt-6\.2-sol/);
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); }
});

it('threads explicitModel from CodeBuddyClient to ChatGptResponsesProvider without per-call opts.model', async () => {
  const client = new CodeBuddyClient(CHATGPT_OAUTH_SENTINEL, 'gpt-6.9-unlisted', CHATGPT_OAUTH_BASE_URL, {
    explicitModel: true,
    enableFallbacks: false,
    enableCredentialPool: false,
  });
  const internal = (client as unknown as {
    chatgptProvider: {
      authProvider: () => Promise<{ access_token: string; is_fedramp: boolean }>;
      modelCatalogProvider?: () => Promise<null>;
    };
  }).chatgptProvider;
  internal.authProvider = async () => ({ access_token: 'fixture', is_fedramp: false });
  internal.modelCatalogProvider = async () => null;
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    'data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } },
  ));
  try {
    for await (const _ of client.chatStream([{ role: 'user', content: 'OK' }], [])) { /* drain */ }
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).model).toBe('gpt-6.9-unlisted');
    expect(client.getLastEffectiveModel()).toBe('gpt-6.9-unlisted');
  } finally { vi.restoreAllMocks(); }
});

it('resolveCodexModel respects explicit requests and warns when remapping an implicit non-Codex default', () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    expect(resolveCodexModel('gpt-6.9-unlisted', true)).toBe('gpt-6.9-unlisted');
    expect(warn).not.toHaveBeenCalled();

    expect(resolveCodexModel('grok-code-fast-1', false, 'gpt-6.2-sol')).toBe('gpt-6.2-sol');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('grok-code-fast-1'));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gpt-6.2-sol'));
  } finally { vi.restoreAllMocks(); }
});
