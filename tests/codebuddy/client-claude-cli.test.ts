import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ chat: vi.fn(), stream: vi.fn(), setModel: vi.fn(), create: vi.fn(), options: [] as unknown[] }));
vi.mock('../../src/codebuddy/providers/provider-claude-cli.js', () => ({
  CLAUDE_CLI_DEFAULT_MODEL: 'claude-cli/default',
  ClaudeCliProvider: class {
    constructor(options: unknown) { state.options.push(options); }
    chat = state.chat;
    chatStream = state.stream;
    setModel = state.setModel;
  },
}));
vi.mock('openai', () => ({ default: class { chat = { completions: { create: state.create } }; } }));
vi.mock('../../src/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../../src/utils/retry.js', () => ({ retry: (fn: () => unknown) => fn(), RetryStrategies: { llmApi: {} }, RetryPredicates: { llmApiError: () => true } }));
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { findRuntimeProvider, resolveProviderFromCatalog } from '../../src/providers/provider-catalog.js';
import { isModelCompatibleWithProvider } from '../../src/providers/model-provider-compat.js';
import { getModelToolConfig } from '../../src/config/model-tools.js';
import { classifyProviderModelEgress } from '../../src/providers/model-egress.js';
import { resetProviderHealthStoreForTests, setProviderHealthPathForTests } from '../../src/providers/provider-health.js';

const messages = [{ role: 'user' as const, content: 'Bonjour' }];
const ok = { choices: [{ message: { role: 'assistant', content: 'bonjour' }, finish_reason: 'stop' }] };
let home: string;
beforeEach(() => {
  vi.clearAllMocks();
  state.options.length = 0;
  home = mkdtempSync(path.join(tmpdir(), 'claude-client-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', 'false');
  vi.stubEnv('CODEBUDDY_LLM_FAILOVER', 'false');
  vi.stubEnv('CODEBUDDY_CLAUDE_CLI_MODEL', '');
  vi.stubEnv('CODEBUDDY_CLAUDE_CLI_PATH', '/custom/claude');
  vi.stubEnv('CODEBUDDY_CLAUDE_CLI_TIMEOUT_MS', '12345');
  setProviderHealthPathForTests(path.join(home, 'health.json'));
  resetProviderHealthStoreForTests();
});
afterEach(() => {
  resetProviderHealthStoreForTests();
  setProviderHealthPathForTests(undefined);
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('Claude CLI routing', () => {
  for (const [key, url] of [['claude-cli', undefined], ['unused', 'claude-cli://local'], ['claude-cli', 'https://chatgpt.com/backend-api/codex'], ['claude-cli', 'https://generativelanguage.googleapis.com']]) {
    it(`selects by sentinel or synthetic URL (${key})`, async () => {
      state.chat.mockResolvedValueOnce(ok);
      const client = new CodeBuddyClient(key!, undefined, url, { enableFallbacks: false });
      expect(client.getProviderName()).toContain('Claude Code CLI');
      expect(client.isSubscriptionAuth()).toBe(true);
      expect(client.getCurrentModel()).toBe('claude-cli/default');
      expect(state.options).toEqual([{ binaryPath: '/custom/claude', model: 'claude-cli/default', requestTimeoutMs: 12345 }]);
      expect(await client.chat(messages)).toEqual(ok);
      expect(state.chat).toHaveBeenCalledTimes(1);
      expect(state.create).not.toHaveBeenCalled();
    });
  }
  it('keeps configurable and switched models, routes streaming too', async () => {
    vi.stubEnv('CODEBUDDY_CLAUDE_CLI_MODEL', 'claude-cli/custom-model');
    const client = new CodeBuddyClient('claude-cli', undefined, 'claude-cli://local', { enableFallbacks: false });
    expect(client.getCurrentModel()).toBe('claude-cli/custom-model');
    client.setModel('claude-cli/new-model');
    expect(state.setModel).toHaveBeenCalledWith('claude-cli/new-model');
    state.stream.mockImplementationOnce(async function* () { yield { choices: [{ delta: { content: 'stream' }, finish_reason: 'stop' }] }; });
    const chunks = [];
    for await (const c of client.chatStream(messages)) chunks.push(c);
    expect(chunks[0]?.choices[0]?.delta.content).toBe('stream');
  });
  it('catalog selects subscription without a key, stays opt-in and disables tool capabilities', () => {
    const resolved = resolveProviderFromCatalog({ env: { CODEBUDDY_PROVIDER: 'claude-cli', CODEBUDDY_CLAUDE_CLI_MODEL: 'claude-cli/arbitrary-model' } });
    expect(resolved).toMatchObject({ provider: 'claude-cli', apiKey: 'claude-cli', defaultModel: 'claude-cli/arbitrary-model', baseURL: 'claude-cli://local' });
    expect(resolveProviderFromCatalog({ env: { CODEBUDDY_CLAUDE_CLI_PATH: '/installed/claude' } })).toBeNull();
    expect(findRuntimeProvider('claude-code')?.id).toBe('claude-cli');
    expect(isModelCompatibleWithProvider('claude-cli/custom-model', 'claude-cli')).toBe(true);
    expect(isModelCompatibleWithProvider('gpt-old-saved-model', 'claude-cli')).toBe(false);
    for (const name of ['claude-cli/default', 'claude-cli/arbitrary-model']) {
      expect(getModelToolConfig(name)).toMatchObject({ supportsToolCalls: false, enabledTools: [], maxToolRounds: 0, codeExec: 'off' });
    }
    expect(classifyProviderModelEgress('claude-cli', 'claude-cli://local', true)).toBe('cloud');
  });
  it('declared fallback switches on quota and never on missing login', async () => {
    vi.stubEnv('CODEBUDDY_PROVIDER_FALLBACK', 'true');
    vi.stubEnv('CODEBUDDY_FALLBACK_CHAIN', 'openai:custom-model');
    vi.stubEnv('OPENAI_API_KEY', 'test-only-key');
    state.chat.mockRejectedValueOnce(Object.assign(new Error('limit reached'), { code: 'usage_limit_reached', status: 429 }));
    const pinned = new CodeBuddyClient('claude-cli', undefined, 'claude-cli://local', { enableFallbacks: false });
    await expect(pinned.chat(messages)).rejects.toThrow('limit reached');
    expect(state.create).not.toHaveBeenCalled();
    state.chat.mockRejectedValueOnce(Object.assign(new Error('limit reached'), { code: 'usage_limit_reached', status: 429 }));
    state.create.mockResolvedValueOnce(ok);
    const client = new CodeBuddyClient('claude-cli', undefined, 'claude-cli://local', { enableFallbacks: true });
    expect(await client.chat(messages)).toMatchObject(ok);
    expect(state.create).toHaveBeenCalledTimes(1);
    resetProviderHealthStoreForTests();
    state.chat.mockRejectedValueOnce(Object.assign(new Error('Not logged in'), { status: 401 }));
    const unauth = new CodeBuddyClient('claude-cli', undefined, 'claude-cli://local', { enableFallbacks: true });
    await expect(unauth.chat(messages)).rejects.toThrow('Not logged in');
    expect(state.create).toHaveBeenCalledTimes(1);
  });
});
