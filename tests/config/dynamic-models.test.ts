import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshModels, readModelsCache, modelsCachePath } from '../../src/config/model-discovery-cache.js';
import { resolveModelRole } from '../../src/config/model-role-resolver.js';
import { getProviderDefaultModel } from '../../src/config/model-defaults.js';
import { parseCatalogueConfig, resolveStartupModel } from '../../src/config/model-catalogue.js';
import { createModelsCommand, renderModelsRoles } from '../../src/commands/models-command.js';
import { discoverProviderModels, normalizeDiscoveryURL } from '../../src/providers/model-discovery.js';

describe('dynamic models', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cb-models-'));
    env = { HOME: home, CODEBUDDY_HOME: home, CODEBUDDY_DYNAMIC_MODELS: 'true' };
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(home, { recursive: true }); });

  const target = { provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1' };
  function mockTags() {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ models: [{ name: 'new-local:latest' }] })));
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }
  it('discovers Ollama tags through the inventory, dates and persists the cache without credentials', async () => {
    const fetcher = mockTags();
    const result = await refreshModels({ ...target, env, apiKey: 'not-for-disk' });
    expect(result.source).toBe('network');
    expect(result.models.map(m => m.id)).toEqual(['new-local:latest']);
    expect(fetcher.mock.calls[0]?.[0]).toBe('http://127.0.0.1:11434/api/tags');
    const raw = readFileSync(modelsCachePath(target.provider, target.baseURL, env), 'utf8');
    expect(raw).not.toContain('not-for-disk');
    expect(JSON.parse(raw)).toMatchObject({ provider: 'ollama', ttlMs: 3600000 });
    expect(Number.isFinite(Date.parse(JSON.parse(raw).updatedAt))).toBe(true);
  });
  it('uses fresh disk cache for one hour, then refreshes', async () => {
    const fetcher = mockTags();
    await refreshModels({ ...target, env, now: 10000000 });
    expect((await refreshModels({ ...target, env, now: 10000001 })).source).toBe('cache');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await refreshModels({ ...target, env, now: 13600001 });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('force bypasses a fresh cache and scopes it to provider and endpoint', async () => {
    const fetcher = mockTags();
    await refreshModels({ ...target, env });
    await refreshModels({ ...target, env, force: true });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(readModelsCache('ollama', 'http://other:11434/v1', env)).toBeNull();
    expect(readModelsCache('openai', target.baseURL, env)).toBeNull();
  });
  it('keeps stale cache on network failure and ignores corrupt JSON', async () => {
    mockTags();
    await refreshModels({ ...target, env, now: 10000000 });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const result = await refreshModels({ ...target, env, now: 20000000 });
    expect(result.source).toBe('stale-cache');
    expect(result.models[0]?.id).toBe('new-local:latest');
    writeFileSync(modelsCachePath(target.provider, target.baseURL, env), '{bad');
    expect(readModelsCache(target.provider, target.baseURL, env)).toBeNull();
    expect((await refreshModels({ ...target, env })).source).toBe('snapshot');
  });
  it('GETs OpenAI compatible /models, and fails open on invalid schemas or write errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'future-model' }] }))));
    const remote = { provider: 'openai', baseURL: 'https://example.test/v1', env };
    expect((await refreshModels(remote)).models[0]?.id).toBe('future-model');
    expect(fetch).toHaveBeenCalledWith('https://example.test/v1/models', expect.objectContaining({ method: 'GET' }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')));
    expect((await refreshModels({ ...remote, force: true })).source).toBe('stale-cache');
    mockTags();
    writeFileSync(join(home, 'blocked'), 'file');
    const unwritable = await refreshModels({ ...target, env: { ...env, CODEBUDDY_HOME: join(home, 'blocked') } });
    expect(unwritable.source).toBe('network');
    expect(unwritable.warning).toMatch(/non écrit/);
    expect(unwritable.models[0]?.id).toBe('new-local:latest');
  });
  it('selects explicit > env > TOML role > discovered > centralized fallback', async () => {
    mockTags(); await refreshModels({ ...target, env });
    mkdirSync(join(home, '.codebuddy'), { recursive: true });
    writeFileSync(join(home, '.codebuddy/config.toml'), '[model_roles]\nfast = "user-fast"\n');
    expect(resolveModelRole('fast', { ...target, env }).model).toBe('user-fast');
    expect(resolveModelRole('fast', { ...target, env: { ...env, CODEBUDDY_MODEL_FAST: 'env-fast' } }).model).toBe('env-fast');
    expect(resolveModelRole('fast', { ...target, env, explicit: 'explicit' }).model).toBe('explicit');
    expect(resolveModelRole('primary', { ...target, env }).model).toBe('new-local:latest');
    expect(resolveModelRole('primary', { provider: 'xai', env }).model).toBe('grok-code-fast-1');
    expect(resolveModelRole('companion', { provider: 'chatgpt', env: { ...env, CODEBUDDY_DYNAMIC_MODELS: 'false' } }).model).toBe('gpt-5.6-sol');
  });
  it('retains missing explicit choices and warns with available candidates', async () => {
    mockTags(); await refreshModels({ ...target, env });
    const warn = vi.fn();
    const result = resolveModelRole('primary', { ...target, env, explicit: 'missing', warn });
    expect(result.model).toBe('missing');
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/missing.*new-local:latest/));
  });
  it('does not infer unknown vision/video capabilities from a name', async () => {
    mockTags(); await refreshModels({ ...target, env });
    expect(resolveModelRole('vision', { ...target, env }).source).toBe('fallback');
    expect(resolveModelRole('video', { ...target, env }).source).toBe('fallback');
  });
  it('supports multilingual role names, aliases and role rendering', () => {
    const doc = parseCatalogueConfig('[model_roles]\nfast = "quick"\nvision = "camera"\ncompanion = "friend"\nvideo = "movie"\n');
    expect(doc.roles.fast).toBe('quick');
    expect(resolveModelRole('rapide', { env, document: doc }).model).toBe('quick');
    expect(renderModelsRoles({ configText: '[model_roles]\nfast = "quick"', env })).toContain('rapide: quick');
    expect(createModelsCommand().commands.map(c => c.name())).toEqual(expect.arrayContaining(['list', 'show', 'refresh', 'roles']));
  });
  it('applies profile roles without losing other roles in the document', () => {
    const document = parseCatalogueConfig('[model_roles]\nfast = "global-fast"\n[profiles.work.model_roles]\nfast = "profile-fast"\n');
    expect(resolveModelRole('fast', { env, document, profile: 'work' }).model).toBe('profile-fast');
  });
  it('keeps role fallback within the requested provider and ignores cache when disabled', async () => {
    mockTags(); await refreshModels({ ...target, env });
    expect(resolveModelRole('primary', { ...target, env: { ...env, CODEBUDDY_DYNAMIC_MODELS: 'false' } }).model).toBe('llama3.2');
    expect(resolveModelRole('video', { ...target, env }).model).toBe('llama3.2');
  });
  it('bounds discovery responses and refuses credential-bearing URLs and unsupported protocols', async () => {
    expect(() => normalizeDiscoveryURL('https://user:password@example.test/v1')).toThrow(/credentials/);
    expect(() => normalizeDiscoveryURL('ftp://example.test')).toThrow(/HTTP/);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('x', { headers: { 'content-length': '5000000' } })));
    await expect(discoverProviderModels(target)).rejects.toThrow(/too large/);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ models: [{ name: 'bad\nmodel' }] }))));
    await expect(discoverProviderModels(target)).rejects.toThrow(/identifier/);
  });
  it('wires provider defaults to the principal role at call time', () => {
    vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'true');
    vi.stubEnv('CODEBUDDY_MODEL_PRIMARY', 'changing-primary');
    expect(getProviderDefaultModel('xai')).toBe('changing-primary');
  });
  it('lets the enabled CLI retain a future configured primary without a duplicate metadata declaration', () => {
    expect(resolveStartupModel({
      env, configText: '[model_roles]\nprimary = "future-primary"\n',
      detected: { provider: 'ollama', defaultModel: 'old' },
    }).model).toBe('future-primary');
  });
});
