import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODELS_CACHE_TTL_MS, readModelsCache, refreshModels } from '../../src/config/model-discovery-cache.js';
import { resolveModelRole } from '../../src/config/model-role-resolver.js';

let home: string;
let env: NodeJS.ProcessEnv;
const baseURL = 'http://127.0.0.1:12345/v1';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cb-stale-review-'));
  env = { HOME: home, CODEBUDDY_HOME: home, CODEBUDDY_DYNAMIC_MODELS: 'true' };
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(home, { recursive: true }); });

it('avertit une seule fois des lectures périmées sans GET et conserve le repli ouvert', async () => {
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'chat-futur', capabilities: ['completion'] }] })));
  vi.stubGlobal('fetch', fetcher);
  const target = { provider: 'ollama', baseURL, env };
  await refreshModels({ ...target, now: Date.now() - MODELS_CACHE_TTL_MS - 1000 });
  fetcher.mockClear();
  const warn = vi.fn();
  expect(resolveModelRole('primary', { ...target, warn }).model).toBe('chat-futur');
  expect(resolveModelRole('fast', { ...target, warn }).model).toBe('chat-futur');
  expect(readModelsCache('ollama', baseURL, env, { warn })?.models[0]?.id).toBe('chat-futur');
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/stale.*models refresh/i));
  expect(fetcher).not.toHaveBeenCalled();
});

it('ne signale pas un cache frais et signale une nouvelle expiration après rafraîchissement', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'chat-futur' }] }))));
  const target = { provider: 'ollama', baseURL, env };
  const now = Date.now();
  await refreshModels({ ...target, now });
  const warn = vi.fn();
  readModelsCache('ollama', baseURL, env, { warn, now });
  expect(warn).not.toHaveBeenCalled();
  readModelsCache('ollama', baseURL, env, { warn, now: now + MODELS_CACHE_TTL_MS });
  readModelsCache('ollama', baseURL, env, { warn, now: now + MODELS_CACHE_TTL_MS });
  expect(warn).toHaveBeenCalledTimes(1);
  await refreshModels({ ...target, now: now + MODELS_CACHE_TTL_MS, force: true });
  readModelsCache('ollama', baseURL, env, { warn, now: now + MODELS_CACHE_TTL_MS * 2 });
  expect(warn).toHaveBeenCalledTimes(2);
});

it('localizes refresh and profile messages in English and explicit French', async () => {
  const { initializeCliLocale } = await import('../../src/i18n/index.js');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  const target = { provider: 'ollama', baseURL, env };
  expect((await refreshModels(target)).warning).toMatch(/Discovery unavailable/);
  expect(() => resolveModelRole('fast', { ...target, profile: 'missing' })).toThrow(/Unknown model profile/);
  try {
    initializeCliLocale({ CODEBUDDY_LOCALE: 'fr' });
    expect((await refreshModels(target)).warning).toMatch(/Découverte indisponible/);
    expect(() => resolveModelRole('fast', { ...target, profile: 'missing' })).toThrow(/Profil de modèles inconnu/);
  } finally { initializeCliLocale({}); }
});

it('uses the selected language for invalid catalogues', async () => {
  const { parseCatalogueConfig } = await import('../../src/config/model-catalogue.js');
  const { initializeCliLocale } = await import('../../src/i18n/index.js');
  const invalid = () => parseCatalogueConfig('[catalogue]\nmode="bad"');
  expect(invalid).toThrow(/Invalid model configuration.*Unknown mode "bad"/);
  try {
    initializeCliLocale({ CODEBUDDY_LOCALE: 'fr' });
    expect(invalid).toThrow(/Configuration de modèle invalide.*mode « bad » inconnu/);
  } finally { initializeCliLocale({}); }
});

it('uses French for discovery errors and local selection warnings when requested', async () => {
  const { initializeCliLocale } = await import('../../src/i18n/index.js');
  const { normalizeDiscoveryURL } = await import('../../src/providers/model-discovery.js');
  const { localProviderChoice } = await import('../../src/providers/local-provider-choice.js');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  try {
    initializeCliLocale({ CODEBUDDY_LOCALE: 'fr' });
    expect(() => normalizeDiscoveryURL('file:///catalog')).toThrow(/URL du catalogue/);
    expect((await localProviderChoice('ollama', 'my-tag', {})).warning).toContain('Impossible de vérifier');
  } finally { initializeCliLocale({}); }
});
