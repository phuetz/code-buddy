import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadClientRuntime, parseClientRuntime } from '../../src/config/client-runtime.js';
import fixture from '../fixtures/gemini-provider-config.json' with { type: 'json' };
import defaults from '../../src/config/data/client-runtime.json' with { type: 'json' };

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
it('validates all bundled settings', () => {
  expect(parseClientRuntime(defaults)).toEqual(defaults);
});
it.each([
  { unknown: 'value' },
  { advisorProcess: { timeoutMs: 2 ** 31 } },
  { advisorProcess: { agyGraceMs: 0 } },
  { advisorProcess: { stopSignal: 'unknown' } },
  { advisorProcess: { forceSignal: 'SIGTERM' } },
  { defaults: { geminiTimeoutMs: -1 } },
  { defaults: { ollamaTagsTimeoutMs: 0 } },
  { defaults: { runtimeContextTimeoutMs: -1 } },
  { endpoints: { lmStudio: 'file:///tmp/socket' } },
  { defaults: { malformedRetries: 'invalid' } },
  { endpoints: { generate: 'missing model' } },
  { endpoints: { geminiPath: '[' } },
  { endpoints: { chatgpt: 'not a URL' } },
  { env: { maxTokens: '' } },
])('rejects invalid overlays before dispatch', overlay => {
  expect(() => parseClientRuntime(overlay)).toThrow();
});
it('loads a per-user partial overlay without losing defaults', () => {
  const home = mkdtempSync(join(tmpdir(), 'client-runtime-'));
  dirs.push(home);
  const dir = join(home, ...defaults.locations.directory);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, defaults.locations.filename), JSON.stringify({ models: { geminiFallback: 'fixture-fallback' } }));
  const loaded = loadClientRuntime({ [defaults.locations.homeEnv[0]]: home });
  expect(loaded.models.geminiFallback).toBe('fixture-fallback');
  expect(loaded.defaults).toEqual(defaults.defaults);
});

it('applies the user overlay in the provider and keeps per-call options authoritative', async () => {
  const home = mkdtempSync(join(tmpdir(), 'client-runtime-provider-'));
  dirs.push(home);
  const dir = join(home, ...defaults.locations.directory);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, defaults.locations.filename), JSON.stringify(fixture.overlay));
  vi.stubEnv(defaults.locations.homeEnv[0], home);
  vi.resetModules();
  const { GeminiNativeProvider } = await import('../../src/codebuddy/providers/provider-gemini-native.js');
  const fetch = vi.fn().mockImplementation(async () => Response.json({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }));
  vi.stubGlobal('fetch', fetch);
  const provider = new GeminiNativeProvider({ apiKey: 'test', ...fixture.provider });
  await provider.chat([{ role: 'user', content: 'hello' }]);
  await provider.chat([{ role: 'user', content: 'hello' }], undefined, { temperature: fixture.explicitTemperature });
  expect(fetch.mock.calls[0][0]).toBe(fixture.provider.baseURL + fixture.overlay.endpoints.generate.replace('{model}', fixture.provider.model));
  expect(JSON.parse(fetch.mock.calls[0][1].body).generationConfig.temperature).toBe(fixture.overlay.defaults.temperature);
  expect(JSON.parse(fetch.mock.calls[1][1].body).generationConfig.temperature).toBe(fixture.explicitTemperature);
});
