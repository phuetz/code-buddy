import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHATGPT_OAUTH_SENTINEL, CodeBuddyClient } from '../../../src/codebuddy/client.js';
import { ChatGptResponsesProvider, resolveCodexModel } from '../../../src/codebuddy/providers/provider-chatgpt-responses.js';
import { rememberNamedModel } from '../../../src/config/named-models.js';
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

it('does not auto-fallback when the backend rejects an explicit /model selection and names the model and catalog', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
    JSON.stringify({ error: { code: 'model_not_supported', message: 'not supported' } }),
    { status: 400 },
  ));
  const provider = new ChatGptResponsesProvider({
    model: 'gpt-6.2-sol',
    defaultMaxTokens: 1000,
    authProvider: async () => ({ access_token: 'fixture', is_fedramp: false }),
    modelCatalogProvider: async () => ({ fetchedAt: 0, models: [{
      slug: 'gpt-6.2-sol', priority: 0, supportedReasoningEfforts: [], useResponsesLite: false,
    }] }),
  });
  provider.setModel('gpt-6.9-unlisted');
  try {
    await expect(async () => {
      for await (const _ of provider.chatStream([{ role: 'user', content: 'OK' }], [])) { /* drain */ }
    }).rejects.toThrow(/gpt-6\.9-unlisted[\s\S]*gpt-6\.2-sol/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).model).toBe('gpt-6.9-unlisted');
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

describe('a model that came out after this version', () => {
  const answered = () => new Response('data: {"type":"response.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  const refused = () => new Response(JSON.stringify({ error: { code: 'model_not_supported', message: 'not supported' } }), { status: 400 });
  const catalog = (...slugs: string[]) => async () => ({ fetchedAt: 0, models: slugs.map(slug => ({ slug, priority: 0, supportedReasoningEfforts: [], useResponsesLite: false })) });
  /** Nobody named it on the command line: a saved choice, or a command without a session. */
  async function ask(model: string, modelCatalogProvider?: ReturnType<typeof catalog>, ...answers: Response[]) {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const answer of answers.length > 0 ? answers : [answered()]) fetch.mockResolvedValueOnce(answer);
    const provider = new ChatGptResponsesProvider({
      model, defaultMaxTokens: 1000, authProvider: async () => ({ access_token: 'fixture', is_fedramp: false }), ...(modelCatalogProvider ? { modelCatalogProvider } : {}),
    });
    for await (const _ of provider.chatStream([{ role: 'user', content: 'OK' }], [])) { /* drain */ }
    return fetch.mock.calls.map(([, init]) => (JSON.parse(String(init?.body)) as { model: string }).model);
  }
  beforeEach(() => { vi.spyOn(logger, 'warn').mockImplementation(() => {}); vi.spyOn(process.stderr, 'write').mockImplementation(() => true); });
  afterEach(() => { vi.restoreAllMocks(); });

  it('is sent as it is, with or without the list of the account', async () => {
    expect(await ask('gpt-7-nova')).toEqual(['gpt-7-nova']);
    vi.mocked(globalThis.fetch).mockReset();
    expect(await ask('gpt-7-nova', catalog('gpt-6-sol'))).toEqual(['gpt-7-nova']);
    vi.mocked(globalThis.fetch).mockReset();
    expect(await ask('nova-2', catalog('nova-2'))).toEqual(['nova-2']);
  });

  it('gives way only when the service refuses it', async () => {
    expect(await ask('gpt-7-nova', catalog('gpt-6-sol'), refused(), answered())).toEqual(['gpt-7-nova', 'gpt-6-sol']);
  });

  it('is not a default inherited from elsewhere, unless someone chose that name', async () => {
    for (const model of ['gpt-4o', 'claude-opus-5-5', 'grok-code-fast-1']) expect(resolveCodexModel(model, false, 'gpt-6-sol')).toBe('gpt-6-sol');
    rememberNamedModel('claude-opus-5-5');
    expect(resolveCodexModel('claude-opus-5-5', false, 'gpt-6-sol')).toBe('claude-opus-5-5');
  });
});
