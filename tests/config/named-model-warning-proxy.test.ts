/** Behind a proxy, whatever names it, the shipped lists and families say nothing. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProviderCommand } from '../../src/commands/provider.js';
import { namedModelWarning } from '../../src/config/session-model.js';
import { RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';

const PROXY = 'http://192.0.2.9/v1';
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'proxy-warning-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const entry of RUNTIME_PROVIDER_CATALOG) {
    for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) vi.stubEnv(name, undefined);
  }
  Reflect.deleteProperty(SettingsManager, 'instance');
  getSettingsManager({ userSettingsPath: join(home, 'user-settings.json'), projectSettingsPath: join(home, '.codebuddy/settings.json') });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

it.each([
  ['claude-sonnet-5-5', 'openai'],
  ['qwen3:8b', 'openai'],
  ['gpt-6-luna', 'gemini'],
])('%s at a proxy of %s given to the session: no warning', (model, provider) => {
  expect(namedModelWarning(model, provider, PROXY)).toBeUndefined();
});

it.each([undefined, 'https://api.openai.com/v1'])('the warning stays at the vendor itself (%s)', address => {
  expect(namedModelWarning('claude-sonnet-5-5', 'openai', address)).toContain('looks like a model of');
});

it.each([
  [PROXY, false],
  ['https://api.openai.com/v1', true],
])('buddy provider model, with OpenAI saved at %s, warns: %s', async (baseURL, isWarned) => {
  writeFileSync(join(home, 'user-settings.json'), JSON.stringify({ provider: 'openai', baseURL, model: 'gpt-6-luna' }));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await createProviderCommand().exitOverride().parseAsync(['model', 'claude-sonnet-5-5'], { from: 'user' });
  expect(warn.mock.calls.flat().join('\n').includes('looks like a model of')).toBe(isWarned);
});

// A program has no address to compare: its warning stays with the address of a session.
it.each([
  ['gpt-6-luna', 'agy-cli', 'agy-cli://local'],
  ['qwen3:8b', 'claude-cli', 'claude-cli://local'],
])('%s for %s at %s still warns', (model, provider, address) => {
  expect(namedModelWarning(model, provider, address)).toContain('looks like a model of');
});

// The address in use decides: a proxy left in the shell is not where the model goes.
it('the warning stays at the vendor itself with a proxy left in the environment', () => {
  vi.stubEnv('OPENAI_BASE_URL', PROXY);
  expect(namedModelWarning('claude-sonnet-5-5', 'openai', 'https://api.openai.com/v1')).toContain('looks like a model of');
  expect(namedModelWarning('claude-sonnet-5-5', 'openai')).toBeUndefined();
});
