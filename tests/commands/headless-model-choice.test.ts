/** `buddy -p "/model X"` and `buddy -p "/new X"`: no terminal interface, the same owner for the saved model. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CodeBuddyClient } from '../../src/codebuddy/client.js';
import { getEnhancedCommandHandler, resetEnhancedCommandHandler } from '../../src/commands/enhanced-command-handler.js';
import { dispatchSlashPrompt } from '../../src/commands/headless-slash.js';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';

let home: string;
const file = () => join(home, 'user-settings.json');
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'headless-model-'));
  vi.stubEnv('GROK_MODEL', undefined);
  Reflect.deleteProperty(SettingsManager, 'instance');
  getSettingsManager({ userSettingsPath: file(), projectSettingsPath: join(home, '.codebuddy/settings.json') });
});
afterEach(() => {
  resetEnhancedCommandHandler();
  vi.unstubAllEnvs();
  Reflect.deleteProperty(SettingsManager, 'instance');
  rmSync(home, { recursive: true, force: true });
});

it.each(['/model', '/new'])('%s saves the model for the provider of the session only', async command => {
  const before = { provider: 'openai', baseURL: 'https://api.openai.com/v1', model: 'gpt-6-luna' };
  writeFileSync(file(), JSON.stringify(before));
  const client = { getCurrentProvider: () => 'ollama', getBaseURL: () => 'http://127.0.0.1:11434/v1' } as unknown as CodeBuddyClient;
  getEnhancedCommandHandler().setCodeBuddyClient(client);
  const result = await dispatchSlashPrompt(`${command} mine:8b`, { client });
  expect(result).toMatchObject({ handled: true, output: expect.stringContaining('mine:8b') });
  expect(result?.failed).toBeUndefined();
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ ...before, providerModels: { ollama: 'mine:8b' } });
  expect(process.env.GROK_MODEL).toBeUndefined();
});

describe.each(['/model', '/new'])('%s without a known provider', command => {
  const project = () => join(home, '.codebuddy/settings.json');

  it.each([
    { provider: 'openai', model: 'gpt-6-luna' },
    { baseURL: 'https://service.invalid/v1', model: 'served' },
    { providerModels: { ollama: 'mine:8b' } },
  ])('writes nothing next to a saved connection, and fails (%#)', async settings => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    mkdirSync(join(home, '.codebuddy'));
    const before = JSON.stringify(settings);
    writeFileSync(file(), before);
    writeFileSync(project(), '{"maxRounds":12}');
    const result = await dispatchSlashPrompt(`${command} mine:8b`);
    expect(result).toMatchObject({ failed: true, output: expect.stringContaining('Could not save the preference') });
    expect(readFileSync(file(), 'utf8')).toBe(before);
    expect(readFileSync(project(), 'utf8')).toBe('{"maxRounds":12}');
    expect(process.env.GROK_MODEL).toBeUndefined();
  });
});

it.each(['/model', '/new'])('%s accepts a name of another family with a warning, and succeeds', async command => {
  writeFileSync(file(), JSON.stringify({ provider: 'openai', model: 'gpt-6-luna' }));
  const client = { getCurrentProvider: () => 'openai', getBaseURL: () => 'https://api.openai.com/v1' } as unknown as CodeBuddyClient;
  getEnhancedCommandHandler().setCodeBuddyClient(client);
  const result = await dispatchSlashPrompt(`${command} gemini-2.5-pro`, { client });
  expect(result?.failed).toBeUndefined();
  expect(result?.output).toContain('Warning: gemini-2.5-pro looks like a model of Gemini (Google), not of OpenAI');
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ provider: 'openai', model: 'gemini-2.5-pro', providerModels: { openai: 'gemini-2.5-pro' } });
});

// `gpt-6` starts several shipped names, `gpt-6.2` and `qwen3:4b` exactly one.
it.each(['gpt-6', 'gpt-6.2', 'qwen3:4b'])('/model %s saves the name as typed, not a listed one', async name => {
  writeFileSync(file(), JSON.stringify({ provider: 'openai', model: 'gpt-6-luna' }));
  const client = { getCurrentProvider: () => 'openai', getBaseURL: () => 'https://api.openai.com/v1' } as unknown as CodeBuddyClient;
  getEnhancedCommandHandler().setCodeBuddyClient(client);
  const result = await dispatchSlashPrompt(`/model ${name}`, { client });
  expect(result?.failed).toBeUndefined();
  expect(result?.output).toContain(`Model changed to: ${name}\n`);
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ model: name });
});

it('/model brings a difference of case back to the listed name', async () => {
  writeFileSync(file(), JSON.stringify({ provider: 'openai', model: 'gpt-6-luna' }));
  const client = { getCurrentProvider: () => 'openai', getBaseURL: () => 'https://api.openai.com/v1' } as unknown as CodeBuddyClient;
  getEnhancedCommandHandler().setCodeBuddyClient(client);
  await dispatchSlashPrompt('/model GPT-6.2-SOL', { client });
  expect(JSON.parse(readFileSync(file(), 'utf8'))).toMatchObject({ model: 'gpt-6.2-sol' });
});
