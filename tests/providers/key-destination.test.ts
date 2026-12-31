/** A key only goes to the address it was resolved for (aliases, auxiliary overrides, bare clients). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { readSavedKey, saveKeyAndAddress, saveProvider } from '../../src/config/saved-key.js';
import { resolveOnboardedLocalProvider } from '../../src/utils/onboarded-local-provider.js';
import { resolveModelAccess } from '../../src/providers/model-access.js';
import { saveConfig } from '../../src/utils/interactive-setup.js';
import { getProviderGuide, persistProviderSelection, PROVIDER_GUIDES } from '../../src/wizard/onboarding.js';
import { getCodeBuddyProfilePath } from '../../src/utils/codebuddy-home.js';
import { getCredentialManager } from '../../src/security/credential-manager.js';
import { getSettingsManager } from '../../src/utils/settings-manager.js';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { launchFromAlias } from '../helpers/alias-launch.js';
import { createGrillClient } from '../../src/grill/run.js';
import { resolveA2AProviderCredentials } from '../../src/protocols/a2a/codebuddy-executor.js';
import { resolveAuxiliaryLlm } from '../../src/providers/auxiliary-llm.js';
import { resolveRuntimeAuxiliaryProvider } from '../../src/providers/auxiliary-provider.js';
import { isSameDestination, resolveKeyForDestination } from '../../src/providers/key-destination.js';
import { createProviderCommand, PROVIDERS } from '../../src/commands/provider.js';
import { resolveProviderFromCatalog, getDirectRuntimeProviderCatalog } from '../../src/providers/provider-catalog.js';
import { setSessionLlmRoute } from '../../src/providers/session-llm-route.js';

/** The access of a launch that names this address, or none. */
const launchAt = (baseURL?: string) => resolveModelAccess({ flags: baseURL ? { baseURL } : {}, saved: readSavedKey() });

const OPENAI = { apiKey: 'fake-openai', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o' };

beforeEach(() => {
  for (const entry of getDirectRuntimeProviderCatalog()) {
    for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) vi.stubEnv(name, undefined);
  }
  vi.stubEnv('CODEBUDDY_PROVIDER', undefined);
});
afterEach(() => {
  setSessionLlmRoute(null);
  vi.unstubAllEnvs();
});

describe('model alias with a base_url', () => {
  it('does not carry the session key to another address', () => {
    expect(() => launchFromAlias(OPENAI, { model: 'm', baseUrl: 'https://proxy.example/v1' }, {})).toThrow(/No key for/);
  });
  it.each(['fake-openai', 'oauth-chatgpt'])('gives a local server a placeholder instead of %s', (apiKey) => {
    const launched = launchFromAlias(
      { ...OPENAI, apiKey }, { model: 'm', baseUrl: 'http://127.0.0.1:18080/v1' }, {});
    expect(launched).toEqual({ apiKey: 'local', baseURL: 'http://127.0.0.1:18080/v1', model: 'm' });
  });
  it('does not send the key of the alias provider to the --base-url address', () => {
    expect(() => launchFromAlias(
      { apiKey: '', baseURL: 'https://proxy.example/v1', model: 'x' },
      { model: 'm', provider: 'openai' }, { OPENAI_API_KEY: 'fake-openai' },
      { baseURL: 'https://proxy.example/v1' })).toThrow(/No key for/);
  });
  it('keeps the normal uses: same host, explicit key, provider and url named together', () => {
    expect(launchFromAlias(OPENAI, { model: 'm', baseUrl: 'https://api.openai.com/v2' }, {}).apiKey).toBe('fake-openai');
    expect(launchFromAlias(OPENAI, { model: 'm', baseUrl: 'https://proxy.example/v1' }, {}, { apiKey: 'mine' }).apiKey).toBe('mine');
    expect(launchFromAlias(OPENAI, { model: 'm', provider: 'openai', baseUrl: 'https://proxy.example/v1' },
      { OPENAI_API_KEY: 'fake-openai' }).apiKey).toBe('fake-openai');
    expect(launchFromAlias(OPENAI, { model: 'z-ai/glm:free', baseUrl: 'https://openrouter.ai/api/v1' },
      { OPENROUTER_API_KEY: 'fake-router' }).apiKey).toBe('fake-router');
  });
});

describe('auxiliary override of the address only', () => {
  it('does not carry the session key', () => {
    setSessionLlmRoute(OPENAI);
    const env = { CODEBUDDY_AUXILIARY_BASE_URL: 'https://proxy.example/v1' };
    expect(resolveAuxiliaryLlm({ role: 'memory', env })).toEqual({ status: 'blocked', reason: 'no-key', baseURL: env.CODEBUDDY_AUXILIARY_BASE_URL });
    const local = resolveAuxiliaryLlm({ role: 'memory', env: { CODEBUDDY_AUXILIARY_BASE_URL: 'http://127.0.0.1:18080/v1' } });
    expect(local).toMatchObject({ status: 'resolved', provider: { apiKey: 'local' } });
  });
  it('still follows the session, or an explicit key', () => {
    setSessionLlmRoute(OPENAI);
    expect(resolveAuxiliaryLlm({ role: 'memory', env: {} })).toMatchObject({ provider: { apiKey: 'fake-openai' } });
    expect(resolveAuxiliaryLlm({ role: 'memory', env: {
      CODEBUDDY_AUXILIARY_BASE_URL: 'https://proxy.example/v1', CODEBUDDY_AUXILIARY_API_KEY: 'mine',
    } })).toMatchObject({ provider: { apiKey: 'mine', baseURL: 'https://proxy.example/v1' } });
  });
  it('applies to runtime auxiliary tasks too', () => {
    const mainProvider = { ...resolveProviderFromCatalog({ providerOverride: 'openai', env: { OPENAI_API_KEY: 'fake-openai' } })!, model: 'gpt-4o' };
    const resolve = (env: Record<string, string>) => resolveRuntimeAuxiliaryProvider({ task: 'compression', mainProvider, env, hasChatGptOAuth: false });
    expect(resolve({ AUXILIARY_COMPRESSION_BASE_URL: 'https://proxy.example/v1' })?.apiKey).not.toBe('fake-openai');
    expect(resolve({})?.apiKey).toBe('fake-openai');
  });
});

describe('clients built from a key alone', () => {
  it('sends an OpenAI key to OpenAI, not to the default address', () => {
    vi.stubEnv('OPENAI_API_KEY', 'fake-openai');
    expect(new CodeBuddyClient('fake-openai').getBaseURL()).toBe('https://api.openai.com/v1');
  });
  it('keeps the default for a Grok key, an unknown key and GROK_BASE_URL', () => {
    expect(new CodeBuddyClient('unknown').getBaseURL()).toBe('https://api.x.ai/v1');
    vi.stubEnv('GROK_API_KEY', 'fake-grok');
    vi.stubEnv('GROK_BASE_URL', 'https://grok-proxy.example/v1');
    expect(new CodeBuddyClient('fake-grok').getBaseURL()).toBe('https://grok-proxy.example/v1');
  });
  it('does not turn an explicit address into ChatGPT', () => {
    const client = new CodeBuddyClient('oauth-chatgpt', 'qwen3:8b', 'http://127.0.0.1:18080/v1');
    expect(client.getCurrentProvider()).not.toBe('chatgpt');
    expect(client.isOpenAICompatible()).toBe(true);
    expect(new CodeBuddyClient('oauth-chatgpt', 'gpt-6-sol').isOpenAICompatible()).toBe(false);
  });
  it('pairs the A2A executor and grill credentials with their own address', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'fake-openai');
    vi.stubEnv('GROK_BASE_URL', 'https://grok-proxy.example/v1');
    expect(resolveA2AProviderCredentials()).toMatchObject({ apiKey: 'fake-openai', baseURL: 'https://api.openai.com/v1' });
    const grillAt = (flags: { baseURL: string; apiKey?: string }) => createGrillClient(resolveModelAccess({ model: 'gpt-4o', flags }));
    await expect(grillAt({ baseURL: 'https://proxy.example/v1' })).rejects.toThrow(/No key for/);
    const own = await grillAt({ baseURL: 'https://proxy.example/v1', apiKey: 'mine' });
    expect((own as CodeBuddyClient).getApiKey()).toBe('mine');
  });
});

describe('isSameDestination', () => {
  const catalog = getDirectRuntimeProviderCatalog().filter(({ defaultBaseURL }) => /^https?:/.test(defaultBaseURL ?? ''));

  it('tells apart every service of the catalog, except those that share an address', () => {
    const shared = catalog.flatMap((left, index) => catalog.slice(index + 1)
      .filter((right) => isSameDestination(left.defaultBaseURL, right.defaultBaseURL)).map((right) => `${left.id} = ${right.id}`));
    expect(shared).toEqual(['alibaba = alibaba-coding-plan', 'vllm = custom']);
  });
  it.each([
    ['https://opencode.ai/zen/v1', 'https://opencode.ai/zen/go/v1'],
    ['https://gw.example/a/v1', 'https://gw.example/b/v1'],
    ['https://gateway.example/v1/account-a/gw/openai', 'https://gateway.example/v1/account-b/gw/openai'],
    ['https://ai.example/openai/v1', 'https://ai.example/mistral/v1'],
    ['https://ai.example/v1', 'https://ai.example/openai/v1'],
    ['http://localhost:8080/service-a/v1', 'http://localhost:8080/service-b/v1'],
    ['https://chatgpt.com/backend-api/codex', 'https://chatgpt.com/other'],
    ['https://a.openai.azure.com', 'https://b.openai.azure.com'],
  ])('%s is not %s', (left, right) => {
    expect(isSameDestination(left, right)).toBe(false);
  });
  it('accepts the usual ways to write one address', () => {
    // As typed by hand: no version, a final slash, another version.
    for (const { defaultBaseURL = '' } of catalog) {
      const base = defaultBaseURL.replace(/\/v\d+(?:beta)?$/, '');
      for (const typed of [`${defaultBaseURL}/`, base, `${base}/`, `${base}/v1`, `${base}/v2`]) {
        expect(isSameDestination(typed, defaultBaseURL), `${typed} ${defaultBaseURL}`).toBe(true);
      }
    }
    for (const [left, right] of [
      ['http://localhost:11434', 'http://127.0.0.1:11434/v1'], ['http://[::1]:11434/api', 'http://127.0.0.1:11434/v1'], ['127.0.0.1:11434', 'http://localhost:11434/v1'],
      ['http://192.0.2.9:11434', 'http://192.0.2.9:11434/v1'], ['http://localhost:1234', 'http://localhost:1234/v1'], ['http://localhost:13305/api/v1', 'http://localhost:13305/v1'],
      ['https://generativelanguage.googleapis.com/v1beta/openai/', 'https://generativelanguage.googleapis.com/v1beta'],
      ['https://api.deepinfra.com/v1/openai', 'https://api.deepinfra.com/v1'], ['https://api.deepseek.com/beta', 'https://api.deepseek.com/v1'],
      ['https://r.openai.azure.com', 'https://r.openai.azure.com/openai/v1'], ['https://r.openai.azure.com/openai/deployments/gpt/', 'https://r.openai.azure.com'],
    ]) expect(isSameDestination(left, right), `${left} ${right}`).toBe(true);
  });
  it('keeps the key of a service away from its neighbour, and the ChatGPT marker away from another path', () => {
    const at = (baseURL: string, env: NodeJS.ProcessEnv, found?: { provider: string; apiKey: string; baseURL: string }) =>
      resolveModelAccess({ model: 'm', flags: { baseURL }, env, ...(found ? { found } : {}) });
    const env = { OPENCODE_ZEN_API_KEY: 'fake-zen' };
    expect(at('https://opencode.ai/zen/v1', env).apiKey).toBe('fake-zen');
    expect(at('https://opencode.ai/zen/go/v1', env)).toMatchObject({ source: 'none', refusal: expect.stringContaining('No key for') });
    const chatgpt = { provider: 'chatgpt', apiKey: 'oauth-chatgpt', baseURL: 'https://chatgpt.com/backend-api/codex' };
    expect(at(chatgpt.baseURL, {}, chatgpt).apiKey).toBe('oauth-chatgpt');
    expect(at('https://chatgpt.com/other', {}, chatgpt)).toMatchObject({ source: 'none', refusal: expect.stringContaining('No key for') });
  });
});

describe('choosing a provider', () => {
  const settings = getSettingsManager();
  const own = ['fake-old', 'https://proxy.example/v1'] as const;
  beforeEach(() => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return Response.json(String(url).endsWith('/api/tags')
        ? { models: [{ name: 'gemma4:12b', size: 1024 }] }
        : { data: [{ id: 'local-chat' }] });
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    saveProvider({ baseURL: own[1] }, own[0]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    getCredentialManager().deleteCredential('apiKey');
    settings.saveUserSettings({ provider: undefined, baseURL: 'https://api.x.ai/v1', model: undefined });
  });
  const check = (id: string, address?: string) => {
    expect(settings.loadUserSettings().provider, id).toBe(id);
    if (address && /^https?:/.test(address)) expect(settings.getSavedBaseURL(), id).toBe(address);
    expect(readSavedKey(), id).toMatchObject({ apiKey: own[0], keyBaseURL: own[1] });
  };
  const restart = () => resolveModelAccess({
    found: resolveOnboardedLocalProvider(settings.loadUserSettings(), {}), saved: readSavedKey(), env: {},
  });
  const choose = (id: string) => createProviderCommand().parseAsync(['use', id], { from: 'user' });
  it.each(['claude-cli', 'agy-cli', 'ollama', 'lmstudio'])('switches from %s to a saved address on restart', async (id) => {
    for (const save of [() => saveKeyAndAddress(...own), () => saveConfig({ baseURL: own[1], apiKey: own[0], model: 'm' })]) {
      await choose(id);
      expect(restart().provider).toBe(id);
      save();
      expect.soft(restart()).toMatchObject({ baseURL: own[1], apiKey: own[0], source: 'saved' });
    }
  });
  it('uses the address confirmed in setup even when accepting the suggested URL', async () => {
    await choose('claude-cli');
    saveConfig({ apiKey: own[0], model: 'm' });
    expect(restart()).toMatchObject({ baseURL: own[1], apiKey: own[0], source: 'saved' });
  });
  const localProviders = getDirectRuntimeProviderCatalog().filter((entry) => entry.authMode === 'local');
  it.each(localProviders)('restarts $id without environment settings', async ({ id, defaultBaseURL, apiKeyPlaceholder }) => {
    await choose(id);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('will fail without API key'));
    expect(restart()).toMatchObject({ provider: id, baseURL: defaultBaseURL, apiKey: apiKeyPlaceholder });
  });
  it('waits for the subscription login after switching in the wizard', async () => {
    const guide = getProviderGuide('chatgpt');
    await persistProviderSelection(guide, guide.defaultModel, '');
    expect(restart()).toMatchObject({ baseURL: PROVIDERS.chatgpt!.baseURL, source: 'none' });
    expect(restart().apiKey).toBeUndefined();
    expect(launchAt(own[1]).apiKey).toBe(own[0]);
  });
  it('works for each of them by command, and leaves the saved key at its address', async () => {
    expect(Object.keys(PROVIDERS).length).toBeGreaterThan(50);
    for (const [id, { baseURL }] of Object.entries(PROVIDERS)) {
      await createProviderCommand().parseAsync(['use', id], { from: 'user' });
      check(id, baseURL);
    }
  });
  it('works for each of them in the wizard', async () => {
    for (const guide of PROVIDER_GUIDES) {
      await persistProviderSelection({ ...guide, envVar: '' }, 'm', '');
      check(guide.id, guide.baseURL);
    }
  });
});

describe('resolveKeyForDestination', () => {
  it('uses the environment key of the provider at that address', () => {
    const env = { OPENAI_API_KEY: 'fake-openai', OPENROUTER_API_KEY: 'fake-router', OPENAI_BASE_URL: 'http://localhost:4000' };
    expect(resolveKeyForDestination('https://openrouter.ai/api/v1', [], env)).toBe('fake-router');
    expect(resolveKeyForDestination('http://localhost:4000/v1', [], env)).toBe('fake-openai');
    expect(resolveKeyForDestination('https://api.openai.com/v1', [], env)).toBeUndefined();
  });
  it.each([
    ['LMSTUDIO_API_KEY', 1234], ['VLLM_API_KEY', 8000], ['LEMONADE_API_KEY', 13305],
  ])('finds %s whatever the loopback spelling', (name, port) => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      const url = `http://${host}:${port}/v1`;
      expect(resolveKeyForDestination(url, [], { [name]: 'fake-local' }), url).toBe('fake-local');
    }
    expect(resolveKeyForDestination(`http://127.0.0.1:${port + 1}/v1`, [], { [name]: 'fake-local' })).not.toBe('fake-local');
    expect(resolveKeyForDestination(`http://192.0.2.9:${port}/v1`, [], { [name]: 'fake-local' })).not.toBe('fake-local');
  });
  it('uses the ChatGPT login for the ChatGPT address, and only there', () => {
    const chatgpt = 'https://chatgpt.com/backend-api/codex';
    const auth = path.join(getCodeBuddyProfilePath(), 'codex-auth.json');
    const env = { OLLAMA_HOST: 'http://127.0.0.1:9' };
    expect(resolveKeyForDestination(chatgpt, [], env)).toBeUndefined();
    fs.mkdirSync(path.dirname(auth), { recursive: true });
    fs.writeFileSync(auth, JSON.stringify({ tokens: { access_token: 'fake-login' } }));
    try {
      expect(resolveKeyForDestination(chatgpt, [], env)).toBe('oauth-chatgpt');
      expect(resolveKeyForDestination(`${chatgpt}/`, [], env)).toBe('oauth-chatgpt');
      expect(launchFromAlias(OPENAI, { model: 'm', baseUrl: chatgpt }, env).apiKey).toBe('oauth-chatgpt');
      for (const other of ['https://chatgpt.com/other', 'https://chatgpt.example/backend-api/codex']) {
        expect(resolveKeyForDestination(other, [], env), other).toBeUndefined();
      }
    } finally {
      fs.unlinkSync(auth);
    }
  });
  it('ties the saved key to the saved address, whatever the environment says', () => {
    const saved = { apiKey: 'fake-saved', baseURL: 'https://proxy.example/v1' };
    const settings = getSettingsManager();
    vi.spyOn(settings, 'getUserSetting').mockImplementation(((key: 'apiKey' | 'baseURL') => saved[key as 'apiKey']) as never);
    const update = vi.spyOn(settings, 'saveUserSettings').mockImplementation(() => undefined);
    const other = 'https://other.example/v1';
    try {
      expect(launchAt(saved.baseURL).apiKey).toBe('fake-saved');
      expect(launchAt(other).apiKey).toBeUndefined();
      vi.stubEnv('GROK_BASE_URL', other);
      expect(launchAt()).toMatchObject({ baseURL: other, refusal: expect.stringContaining(other) });
      expect(launchAt().apiKey).toBeUndefined();
      expect(saveKeyAndAddress(undefined, other)).toMatch(/belongs to another address/);
      expect(update).not.toHaveBeenCalled();
      expect(saveKeyAndAddress(undefined, saved.baseURL)).toBeUndefined();
      expect(update).toHaveBeenCalledWith(expect.objectContaining({ baseURL: saved.baseURL }));
      vi.stubEnv('GROK_API_KEY', 'fake-grok');
      expect(launchAt(saved.baseURL).apiKey).toBe('fake-saved');
      // The pair of the environment is still a pair.
      expect(launchAt(other).apiKey).toBe('fake-grok');
      vi.stubEnv('GROK_API_KEY', undefined);
      vi.stubEnv('GROK_BASE_URL', undefined);
      expect(launchAt()).toMatchObject(saved);
    } finally {
      vi.restoreAllMocks();
      getCredentialManager().deleteCredential('apiKey');
    }
  });
  describe('saving a key and its address', () => {
    const old = ['fake-old', 'https://api.x.ai/v1'] as const;
    const next = ['fake-new', 'https://other.example/v1'] as const;
    let before: { key?: string; address: string };
    beforeEach(() => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.stubEnv('GROK_API_KEY', undefined);
      vi.stubEnv('GROK_BASE_URL', undefined);
      before = { key: getCredentialManager().getStoredApiKey(), address: getSettingsManager().getSavedBaseURL() };
    });
    afterEach(() => {
      vi.restoreAllMocks();
      const credentials = getCredentialManager();
      if (before.key) credentials.setApiKey(before.key); else credentials.deleteCredential('apiKey');
      getSettingsManager().saveUserSettings({ apiKey: undefined, baseURL: before.address, provider: undefined });
    });
    const savedKeyAt = (address: string) => launchAt(address).apiKey;
    const pair = () => {
      const { apiKey, keyBaseURL } = readSavedKey();
      return [apiKey, keyBaseURL];
    };

    it('takes the address of this run when nothing is saved yet', () => {
      getCredentialManager().deleteCredential('apiKey');
      getSettingsManager().saveUserSettings({ apiKey: undefined, provider: undefined, baseURL: old[1] });
      expect(saveKeyAndAddress('fake-new', undefined, next[1])).toBeUndefined();
      expect(pair()).toEqual(next);
    });
    it('leaves the previous pair when the address is not valid', async () => {
      saveKeyAndAddress(...old);
      expect(() => saveKeyAndAddress('fake-new', 'not an address')).toThrow();
      expect(pair()).toEqual(old);
    });
    it('leaves the previous pair when one of the two files cannot be written', async () => {
      saveKeyAndAddress(...old);
      vi.spyOn(getSettingsManager(), 'saveUserSettings').mockImplementation(() => { throw new Error('disk full'); });
      expect(() => saveKeyAndAddress(...next)).toThrow('disk full');
      expect(pair()).toEqual(old);
    });
    it('does not bring back an old key saved in clear', async () => {
      getSettingsManager().saveUserSettings({ apiKey: 'fake-clear', baseURL: old[1] });
      saveKeyAndAddress(...next);
      expect(pair()).toEqual(next);
      getCredentialManager().deleteCredential('apiKey');
      expect(pair()).toEqual([undefined, undefined]);
    });
    it('keeps the key tied to its address when the address alone changes later', async () => {
      saveKeyAndAddress(...old);
      getSettingsManager().updateUserSetting('baseURL', next[1]);
      expect(launchAt().apiKey).toBeUndefined();
      expect(launchAt(old[1]).apiKey).toBe('fake-old');
    });
    describe.each([['in clear', false], ['encrypted, without its address', true]])('an old key saved %s', (_name, encrypted) => {
      beforeEach(() => {
        getCredentialManager().deleteCredential('apiKey');
        getSettingsManager().saveUserSettings({ apiKey: encrypted ? undefined : 'fake-old', baseURL: old[1] });
        if (encrypted) getCredentialManager().setApiKey('fake-old');
      });
      const openai = { ...getProviderGuide('openai'), envVar: '' };
      const clear = () => getSettingsManager().getUserSetting('apiKey');

      it('does not follow the provider chosen in the wizard without a key', async () => {
        await persistProviderSelection(openai, 'm', '');
        expect(getSettingsManager().getSavedBaseURL()).toBe('https://api.openai.com/v1');
        expect(savedKeyAt('https://api.openai.com/v1')).toBeUndefined();
        expect(pair()).toEqual(old);
        expect(clear()).toBeUndefined();
      });
      it('is replaced by the key typed in the wizard, and does not come back', async () => {
        await persistProviderSelection(openai, 'm', 'fake-new');
        expect(pair()).toEqual(['fake-new', 'https://api.openai.com/v1']);
        getCredentialManager().deleteCredential('apiKey');
        expect(pair()).toEqual([undefined, undefined]);
      });
      it.each([['the settings', 'fake-new'], ['the settings', ''], ['the key', 'fake-new']])('stays in place when %s cannot be written', async (what, key) => {
        if (what === 'the key') vi.spyOn(getCredentialManager(), 'setApiKey').mockImplementationOnce(() => { throw new Error('disk full'); });
        else vi.spyOn(getSettingsManager(), 'saveUserSettings').mockImplementationOnce(() => { throw new Error('disk full'); });
        await expect(persistProviderSelection(openai, 'm', key)).rejects.toThrow('disk full');
        expect(pair()).toEqual(old);
        expect(getSettingsManager().getSavedBaseURL()).toBe(old[1]);
      });
      it('gives way to a key typed alone only at the same address', () => {
        // Used elsewhere by this run (profile, environment): nothing changes.
        expect(saveKeyAndAddress('fake-new', undefined, next[1])).toMatch(/not saved.*other\.example.*api\.x\.ai.*--base-url/);
        expect(pair()).toEqual(old);
        expect(getSettingsManager().getSavedBaseURL()).toBe(old[1]);
        expect(saveKeyAndAddress('fake-new', undefined, old[1])).toBeUndefined();
        expect(pair()).toEqual(['fake-new', old[1]]);
      });
      it('does not follow the address of buddy --setup, and stays when nothing can be written', () => {
        const write = vi.spyOn(getSettingsManager(), 'saveUserSettings').mockImplementationOnce(() => { throw new Error('disk full'); });
        expect(() => saveConfig({ baseURL: next[1], model: 'm' })).toThrow('disk full');
        expect(() => saveConfig({ baseURL: 'not an address', model: 'm' })).toThrow();
        expect(pair()).toEqual(old);
        write.mockRestore();
        saveConfig({ baseURL: next[1], model: 'm' });
        expect(savedKeyAt(next[1])).toBeUndefined();
        expect(pair()).toEqual(old);
        saveConfig({ baseURL: next[1], model: 'm', apiKey: 'fake-new' });
        expect(pair()).toEqual(next);
      });
      it('reports the first error, and does not touch a key saved by another process meanwhile', () => {
        const write = vi.spyOn(getSettingsManager(), 'saveUserSettings').mockImplementation(() => {
          getCredentialManager().setApiKey('fake-other', 'https://elsewhere.example/v1');
          throw new Error('disk full');
        });
        expect(() => saveProvider({ baseURL: next[1] }, 'fake-new')).toThrow('disk full');
        expect(pair()).toEqual(['fake-other', 'https://elsewhere.example/v1']);
        write.mockImplementation(() => {
          vi.spyOn(getCredentialManager(), 'setApiKey').mockImplementation(() => { throw new Error('still full'); });
          vi.spyOn(getCredentialManager(), 'deleteCredential').mockImplementation(() => { throw new Error('still full'); });
          throw new Error('disk full');
        });
        expect(() => saveProvider({ baseURL: next[1] }, 'fake-new')).toThrow('disk full');
      });
      it('does not follow the provider chosen by the command either', () => {
        saveProvider({ baseURL: next[1] });
        expect(savedKeyAt(next[1])).toBeUndefined();
        expect(savedKeyAt(old[1])).toBe('fake-old');
      });
    });
  });
  it.each([
    // [saved provider, saved address, key, address the key is for]
    [undefined, 'https://proxy.example/v1', 'cle-sans-prefixe', 'https://proxy.example/v1'],
    [undefined, 'https://api.x.ai/v1', 'cle-sans-prefixe', 'https://api.x.ai/v1'],
    [undefined, 'https://api.x.ai/v1', 'sk-or-v1-essai', 'https://openrouter.ai/api/v1'],
    ['openrouter', 'https://openrouter.ai/api/v1', 'sk-or-v1-essai', 'https://openrouter.ai/api/v1'],
    ['openrouter', 'https://openrouter.ai/api/v1', 'sk-ant-essai', 'https://api.anthropic.com'],
    ['ollama', 'http://localhost:11434/v1', 'xai-essai', 'https://api.x.ai/v1'],
    // The wizard and `buddy provider use` leave the same trace: nothing says whose key it is.
    ['mistral', 'https://api.mistral.ai/v1', 'cle-sans-prefixe', undefined],
    ['grok', 'https://api.x.ai/v1', 'cle-sans-prefixe', undefined],
    ['ollama', 'http://localhost:11434/v1', 'cle-sans-prefixe', undefined],
  ])('an old key without its address: provider %s, %s, %s', (provider, baseURL, apiKey, owner) => {
    const settings = getSettingsManager();
    const before = settings.getSavedBaseURL();
    try {
      settings.saveUserSettings({ provider, baseURL, apiKey: undefined });
      getCredentialManager().setApiKey(apiKey);
      const { keyBaseURL } = readSavedKey();
      expect(keyBaseURL && new URL(keyBaseURL).host).toBe(owner && new URL(owner).host);
      if (!owner) expect(launchAt()).toMatchObject({ source: 'none', refusal: expect.stringContaining('without the address it was saved for') });
    } finally {
      getCredentialManager().deleteCredential('apiKey');
      settings.saveUserSettings({ provider: undefined, baseURL: before });
    }
  });
  it('accepts a remote Ollama and refuses look-alikes of private names', () => {
    expect(resolveKeyForDestination('http://gpu.example.com:11434/v1', [], {})).toBe('local');
    expect(resolveKeyForDestination('https://gpu.example.com/v1', [], { OLLAMA_HOST: 'https://gpu.example.com' })).toBe('ollama');
    expect(resolveKeyForDestination('https://fcloud.example.com/v1', [], {})).toBeUndefined();
    expect(resolveKeyForDestination('https://[2001:db8::1]/v1', [], {})).toBeUndefined();
  });
});
