/** A model saved for no provider, when the connection moves to another address. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProviderCommand } from '../../src/commands/provider.js';
import { saveKeyAndAddress, saveProvider } from '../../src/config/saved-key.js';
import { savedSessionModel } from '../../src/config/session-model.js';
import { RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { CredentialManager, getCredentialManager } from '../../src/security/credential-manager.js';
import { logger } from '../../src/utils/logger.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';

const SERVER = 'http://192.0.2.77/v1';
const XAI = 'https://api.x.ai/v1';
let home: string;
const file = () => join(home, 'user-settings.json');
const written = () => JSON.parse(readFileSync(file(), 'utf8')) as Record<string, unknown>;
const write = (settings: object) => writeFileSync(file(), JSON.stringify(settings));
let warn: ReturnType<typeof vi.spyOn>;
const warnings = () => warn.mock.calls.map(call => String(call[0])).join('\n');

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'unowned-model-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const entry of RUNTIME_PROVIDER_CATALOG) {
    for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) vi.stubEnv(name, undefined);
  }
  Reflect.deleteProperty(SettingsManager, 'instance');
  CredentialManager.resetInstance();
  getSettingsManager({ userSettingsPath: file(), projectSettingsPath: join(home, 'project/.codebuddy/settings.json') });
  try { getCredentialManager().deleteCredential('apiKey'); } catch { /* none */ }
  warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  CredentialManager.resetInstance();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

it.each([
  { model: 'gpt-6-luna' },
  { defaultModel: 'gpt-6-luna' },
  { baseURL: XAI, model: 'qwen3:8b' },
  // Left by a session on another provider (before 2.4.0).
  { provider: 'openai', baseURL: 'https://api.openai.com/v1', model: 'grok-4-latest' },
])('%j: the new address does not get the model, and its removal is said', settings => {
  const name = settings.model ?? settings.defaultModel!;
  write(settings);
  expect(saveKeyAndAddress('test', SERVER)).toBeUndefined();
  expect(written()).not.toHaveProperty('model');
  expect(written()).not.toHaveProperty('defaultModel');
  expect(written()).not.toHaveProperty('providerModels');
  expect(savedSessionModel('custom').settingsModel).toBeNull();
  expect(warnings()).toContain(`The saved model ${name} is removed`);
});

it('a model of xAI kept with a key saved for xAI stays for xAI', () => {
  write({ baseURL: XAI, model: 'grok-4-latest' });
  getCredentialManager().setApiKey('xai-test', XAI);
  expect(saveKeyAndAddress('test', SERVER)).toBeUndefined();
  expect(written()).not.toHaveProperty('model');
  expect(written().providerModels).toEqual({ grok: 'grok-4-latest' });
  expect(savedSessionModel('custom').settingsModel).toBeNull();
  expect(savedSessionModel('grok').settingsModel).toBe('grok-4-latest');
  expect(warnings()).not.toContain('is removed');
});

it.each([
  ['the same address with another key', { provider: 'openai', baseURL: 'https://api.openai.com/v1', model: 'grok-4-latest' }, 'https://api.openai.com/v1'],
  ['the xAI address, which names nobody', { model: 'gpt-6-luna' }, XAI],
])('%s removes nothing', (_, settings, address) => {
  write(settings);
  expect(saveKeyAndAddress('test', address)).toBeUndefined();
  expect(written().model).toBe(settings.model);
  expect(warnings()).not.toContain('is removed');
});

it('a model given with the new address replaces the one of nobody', () => {
  write({ model: 'gpt-6-luna' });
  saveProvider({ baseURL: SERVER, model: 'served' }, 'test');
  expect(written().model).toBe('served');
  expect(warnings()).not.toContain('is removed');
});

it.each([
  [['use', 'claude'], true],
  [['use', 'claude', '-m', 'claude-sonnet-5-5'], false],
])('buddy provider %j says that the model of nobody is removed: %s', async (args, isSaid) => {
  write({ model: 'gpt-6-luna' });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await createProviderCommand().exitOverride().parseAsync(args, { from: 'user' });
  expect(written().model).not.toBe('gpt-6-luna');
  expect(warnings().includes('The saved model gpt-6-luna is removed')).toBe(isSaid);
});
