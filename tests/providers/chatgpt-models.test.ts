import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn(() => ({ status: 1, stdout: '' })) }));

import {
  CHATGPT_OAUTH_DEFAULT_MODEL,
  resolveCodexClientVersion,
  ChatGptModelCatalogClient,
  getChatGptOAuthFallbackModels,
  isChatGptModelCompatibilityError,
  isChatGptSubscriptionModel,
  modelUsesResponsesLite,
  normalizeChatGptOAuthModel,
  parseChatGptModelCatalog,
  resolveChatGptReasoningEffort,
  selectChatGptOAuthModel,
} from '../../src/providers/chatgpt-models.js';
import { spawnSync } from 'node:child_process';
import { SettingsHierarchy } from '../../src/config/settings-hierarchy.js';
import { getConfigManager } from '../../src/config/toml-config.js';
import { setConfigValue } from '../../src/config/config-mutator.js';
import type { ChatGptAuth } from '../../src/providers/codex-oauth.js';

beforeEach(() => { vi.stubEnv('CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS', '0'); });
afterEach(() => { vi.unstubAllEnvs(); });

const rawCatalog = {
  models: [
    {
      slug: 'hidden-review',
      priority: 0,
      visibility: 'hide',
      supported_in_api: true,
    },
    {
      slug: 'gpt-5.6-terra',
      display_name: 'GPT-5.6-Terra',
      priority: 2,
      visibility: 'list',
      supported_in_api: true,
      use_responses_lite: true,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
        { effort: 'max' },
        { effort: 'ultra' },
      ],
    },
    {
      slug: 'gpt-5.6-sol',
      display_name: 'GPT-5.6-Sol',
      priority: 1,
      visibility: 'list',
      supported_in_api: true,
      use_responses_lite: true,
      context_window: 372000,
      max_context_window: 372000,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
        { effort: 'max' },
        { effort: 'ultra' },
      ],
    },
    {
      slug: 'gpt-5.3-codex-spark',
      priority: 3,
      visibility: 'list',
      supported_in_api: false,
    },
    {
      slug: 'gpt-5.5',
      priority: 7,
      visibility: 'list',
      supported_in_api: true,
      use_responses_lite: false,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }],
    },
  ],
};

function auth(): ChatGptAuth {
  return {
    access_token: 'do-not-log-this-token',
    account_id: 'acct_test',
    is_fedramp: false,
  };
}

describe('ChatGPT OAuth model policy', () => {
  it('canonicalizes the public API alias for the OAuth backend', () => {
    expect(normalizeChatGptOAuthModel('gpt-5.6')).toBe('gpt-5.6-sol');
    expect(CHATGPT_OAUTH_DEFAULT_MODEL).toBe('gpt-6-sol');
    expect(isChatGptSubscriptionModel('gpt-5.6')).toBe(true);
    expect(isChatGptSubscriptionModel('gpt-5.6-luna')).toBe(true);
    expect(isChatGptSubscriptionModel('grok-code-fast-1')).toBe(false);
  });

  it('treats the GPT-6 family as served when the catalogue is unavailable', () => {
    for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']) {
      expect(isChatGptSubscriptionModel(model)).toBe(true);
      expect(selectChatGptOAuthModel(model, null)).toBe(model);
    }
    expect(isChatGptSubscriptionModel('gpt-60')).toBe(false);
  });

  it.each([
    'gpt-5.6-local:latest',
    'o3-mini:latest',
    'openrouter/gpt-5.3-codex',
    'chatgpt/gpt-5.6-luna',
    'gpt-6-sol/local',
  ])('rejects local tags and gateway prefixes (%s) for the subscription', (model) => {
    expect(isChatGptSubscriptionModel(model)).toBe(false);
  });

  it.each([' gpt-5.6 ', 'GPT-5.6-LUNA', 'o3-mini', 'codex-mini-latest'])(
    'preserves canonical subscription names and the public alias (%s)',
    (model) => expect(isChatGptSubscriptionModel(model)).toBe(true),
  );

  it('gives GPT-6 the catalogue defaults when the catalogue is unavailable', () => {
    for (const model of ['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna']) {
      expect(resolveChatGptReasoningEffort(undefined, model, null)).toBe('medium');
      expect(resolveChatGptReasoningEffort('minimal', model, null)).toBe('low');
      expect(modelUsesResponsesLite(model, null)).toBe(true);
    }
    expect(resolveChatGptReasoningEffort('ultra', 'gpt-6-astra', null)).toBe('ultra');
    expect(resolveChatGptReasoningEffort('ultra', 'gpt-6-luna', null)).toBe('max');
  });

  it.each(['gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6.2-sol', 'gpt-6.2-astra'])('%s retains all offline capabilities', (model) => {
    expect(isChatGptSubscriptionModel(model)).toBe(true);
    expect(selectChatGptOAuthModel(model, null)).toBe(model);
    expect(resolveChatGptReasoningEffort(undefined, model, null)).toBe('medium');
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      expect(resolveChatGptReasoningEffort(effort, model, null)).toBe(effort);
    }
    expect(resolveChatGptReasoningEffort('minimal', model, null)).toBe('low');
    expect(modelUsesResponsesLite(model, null)).toBe(true);
  });

  it.each(['gpt-6.2-sol', 'gpt-6.2-astra'])(
    'retient le défaut hors ligne validé pour %s seulement sur activation explicite',
    (model) => {
      vi.stubEnv('CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS', '0');
      try {
        expect(resolveChatGptReasoningEffort(undefined, model, null)).toBe('medium');
        vi.stubEnv('CODEBUDDY_CHATGPT_LOW_OFFLINE_DEFAULTS', '1');
        expect(resolveChatGptReasoningEffort(undefined, model, null)).toBe('low');
        expect(resolveChatGptReasoningEffort('high', model, null)).toBe('high');
        const catalog = parseChatGptModelCatalog({ models: [{
          slug: model, visibility: 'list', supported_in_api: true,
          default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }],
        }] });
        expect(resolveChatGptReasoningEffort(undefined, model, catalog)).toBe('high');
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('filters hidden/unsupported entries and sorts list-visible API models by priority', () => {
    const catalog = parseChatGptModelCatalog(rawCatalog, 'W/"etag"', 123);
    expect(catalog?.models.map((model) => model.slug)).toEqual([
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.5',
    ]);
    expect(catalog?.models[0]).toMatchObject({
      contextWindow: 372000,
      maxContextWindow: 372000,
      useResponsesLite: true,
      defaultReasoningEffort: 'medium',
    });
  });

  it('selects Sol and uses discovered priority order for compatibility fallback', () => {
    const catalog = parseChatGptModelCatalog(rawCatalog)!;
    expect(selectChatGptOAuthModel('unknown-model', catalog)).toBe('gpt-5.6-sol');
    expect(getChatGptOAuthFallbackModels('gpt-5.6-sol', catalog)).toEqual([
      'gpt-5.6-terra',
      'gpt-5.5',
    ]);
    expect(getChatGptOAuthFallbackModels('gpt-5.6-sol', null)).toEqual(['gpt-5.5']);
  });

  it('recognizes only explicit 400/404 model errors, never auth or quota failures', () => {
    const body = JSON.stringify({ error: { code: 'model_not_supported', message: 'not available' } });
    expect(isChatGptModelCompatibilityError(400, body)).toBe(true);
    expect(isChatGptModelCompatibilityError(404, body)).toBe(true);
    expect(isChatGptModelCompatibilityError(401, body)).toBe(false);
    expect(isChatGptModelCompatibilityError(429, body)).toBe(false);
    expect(isChatGptModelCompatibilityError(400, '{"detail":"bad input"}')).toBe(false);
  });

  it('supports Sol max/ultra and reads Responses Lite from metadata', () => {
    const catalog = parseChatGptModelCatalog(rawCatalog)!;
    expect(resolveChatGptReasoningEffort('ultra', 'gpt-5.6-sol', catalog)).toBe('ultra');
    expect(resolveChatGptReasoningEffort(undefined, 'gpt-5.6-sol', catalog)).toBe('medium');
    expect(resolveChatGptReasoningEffort('ultra', 'gpt-5.5', catalog)).toBe('xhigh');
    expect(modelUsesResponsesLite('gpt-5.6-sol', catalog)).toBe(true);
    expect(modelUsesResponsesLite('gpt-5.5', catalog)).toBe(false);
  });
});

describe('Codex client version resolution', () => {
  it('reads the existing settings hierarchy before trying Codex', () => {
    const load = vi.spyOn(SettingsHierarchy.prototype, 'loadAllLevels').mockImplementation(() => {});
    const get = vi.spyOn(SettingsHierarchy.prototype, 'get').mockReturnValue('0.169.0');
    const detect = vi.fn();
    expect(resolveCodexClientVersion({ envVersion: '', detect })).toBe('0.169.0');
    expect(get).toHaveBeenCalledWith('codexClientVersion');
    expect(detect).not.toHaveBeenCalled();
    load.mockRestore();
    get.mockRestore();
  });

  it('detects Codex once with a bounded spawn and uses it in the catalogue URL', async () => {
    vi.mocked(spawnSync).mockReturnValue({ status: 0, stdout: 'codex-cli 0.170.0\n' } as never);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(rawCatalog), { status: 200 }));
    const settings = vi.spyOn(SettingsHierarchy.prototype, 'get').mockReturnValue(undefined);
    const client = new ChatGptModelCatalogClient({ fetchImpl: fetchMock });
    await client.discover(auth());
    new ChatGptModelCatalogClient({ fetchImpl: fetchMock });
    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('client_version')).toBe('0.170.0');
    expect(spawnSync).toHaveBeenCalledTimes(1);
    expect(spawnSync).toHaveBeenCalledWith('codex', ['--version'], expect.objectContaining({ timeout: 500 }));
    settings.mockRestore();
  });

  it('accepts the TOML config command and reads the configured version after JSON settings', async () => {
    expect((await setConfigValue('codexClientVersion', '0.169.1', { dryRun: true })).success).toBe(true);
    const config = vi.spyOn(getConfigManager(), 'getConfig').mockReturnValue({ codexClientVersion: '0.169.1' } as never);
    const settings = vi.spyOn(SettingsHierarchy.prototype, 'get').mockReturnValue(undefined);
    expect(resolveCodexClientVersion({ envVersion: '', detect: () => '0.170.0' })).toBe('0.169.1');
    settings.mockReturnValue('0.168.0');
    expect(resolveCodexClientVersion({ envVersion: '', detect: () => '0.170.0' })).toBe('0.168.0');
    config.mockRestore();
    settings.mockRestore();
  });

  it('floors only automatically detected versions, including numeric component ordering', () => {
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '', detect: () => 'codex-cli 0.155.1' })).toBe('0.164.0');
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '', detect: () => 'codex-cli 0.163.99' })).toBe('0.164.0');
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '', detect: () => 'codex-cli 1.0.0' })).toBe('1.0.0');
    expect(resolveCodexClientVersion({ envVersion: '0.155.1', settingsVersion: '', detect: () => '0.170.0' })).toBe('0.155.1');
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '0.155.1', detect: () => '0.170.0' })).toBe('0.155.1');
  });

  it('uses environment, then settings, then a bounded installed version, then fallback', () => {
    const spawn = vi.fn(() => 'codex-cli 0.170.0');
    expect(resolveCodexClientVersion({ envVersion: '0.180.0', settingsVersion: '0.175.0', detect: spawn })).toBe('0.180.0');
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '0.175.0', detect: spawn })).toBe('0.175.0');
    expect(spawn).not.toHaveBeenCalled();
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '', detect: spawn })).toBe('0.170.0');
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '', detect: () => { throw new Error('missing'); } })).toBe('0.164.0');
    expect(resolveCodexClientVersion({ envVersion: '', settingsVersion: '', detect: () => 'invalid' })).toBe('0.164.0');
  });
});

describe('ChatGptModelCatalogClient', () => {
  // The backend filters /models by client_version: on 2026-09-23 the same
  // account saw no GPT-6 model with 0.144.1, and all three with 0.155.1.
  it.skipIf(Boolean(process.env.CODEBUDDY_CODEX_CLIENT_VERSION))(
    'announces a client version recent enough to be offered GPT-6',
    async () => {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response(JSON.stringify(rawCatalog), { status: 200 }),
      );
      await new ChatGptModelCatalogClient({ fetchImpl: fetchMock, cacheTtlMs: 0 }).discover(auth());
      const version = new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('client_version')!;
      const [major, minor] = version.split('.').map(Number);
      expect(major! > 0 || minor! >= 163).toBe(true);
    },
  );

  it('sends account auth, client_version, and revalidates with ETag', async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(rawCatalog), {
        status: 200,
        headers: { etag: 'W/"models-v1"' },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }));
    const client = new ChatGptModelCatalogClient({
      fetchImpl: fetchMock,
      clientVersion: '0.144.1',
      cacheTtlMs: 0,
    });

    const first = await client.discover(auth());
    const second = await client.discover(auth());

    expect(second).toEqual({
      ...first,
      fetchedAt: expect.any(Number),
    });
    expect(second!.fetchedAt).toBeGreaterThanOrEqual(first!.fetchedAt);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [firstUrl, firstInit] = fetchMock.mock.calls[0]!;
    expect(String(firstUrl)).toContain('/backend-api/codex/models?client_version=0.144.1');
    const firstHeaders = (firstInit as RequestInit).headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe('Bearer do-not-log-this-token');
    expect(firstHeaders['ChatGPT-Account-ID']).toBe('acct_test');

    const secondHeaders = (fetchMock.mock.calls[1]![1] as RequestInit).headers as Record<string, string>;
    expect(secondHeaders['If-None-Match']).toBe('W/"models-v1"');
    expect(JSON.stringify(first)).not.toContain('do-not-log-this-token');
  });
});
