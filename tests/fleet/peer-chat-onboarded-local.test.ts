/**
 * peer.chat auto-detection must see the local provider persisted to
 * ~/.codebuddy/user-settings.json by `buddy onboard` / `buddy doctor --fix`,
 * like the CLI and `buddy server` do. Real run 21/11: a machine onboarded on
 * Ollama (gemma4:12b) without OLLAMA_HOST answered peer.chat through agy-cli
 * (cloud), contrary to the documented "local first" order.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIsolatedHome } from '../helpers/isolated-home.js';

const home = createIsolatedHome('peer-chat-onboarded');

const CLEARED = [
  'CODEBUDDY_PEER_PROVIDER', 'CODEBUDDY_PEER_MODEL', 'CODEBUDDY_PROVIDER', 'CODEBUDDY_MODEL',
  'OLLAMA_HOST', 'OLLAMA_BASE_URL', 'OLLAMA_MODEL',
  'LMSTUDIO_HOST', 'LM_STUDIO_HOST', 'LMSTUDIO_BASE_URL', 'LM_STUDIO_BASE_URL', 'LMSTUDIO_MODEL', 'LM_STUDIO_MODEL',
  'GROK_API_KEY', 'XAI_API_KEY', 'MISTRAL_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY',
  'GEMINI_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'LEMONADE_HOST', 'GEMINI_CLI_PATH',
];

function writeUserSettings(settings: Record<string, unknown>): void {
  const dir = path.join(home.path, '.codebuddy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'user-settings.json'), JSON.stringify(settings), { mode: 0o600 });
}

async function loadFactory(): Promise<typeof import('../../src/fleet/peer-chat-client-factory.js')> {
  vi.resetModules();
  return import('../../src/fleet/peer-chat-client-factory.js');
}

describe('peer.chat auto-detection — onboarded local provider', () => {
  beforeEach(() => {
    home.enter();
    for (const name of CLEARED) vi.stubEnv(name, undefined as unknown as string);
    // An installed agy CLI, as on the machine of the real run.
    const agy = path.join(home.path, 'bin', 'agy');
    fs.mkdirSync(path.dirname(agy), { recursive: true });
    fs.writeFileSync(agy, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('AGY_CLI_PATH', agy);
    vi.stubEnv('GEMINI_CLI_PATH', path.join(home.path, 'bin', 'absent-gemini'));
    vi.stubEnv('CODEBUDDY_CODEX_AUTH_PATH', path.join(home.path, 'absent-auth.json'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    home.leave();
  });

  it('picks the onboarded Ollama model before cloud subscriptions, without touching OLLAMA_HOST', async () => {
    writeUserSettings({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' });
    const { createPeerChatClientFromEnv, resolveProviderFromEnv } = await loadFactory();

    expect(createPeerChatClientFromEnv()?.info).toEqual({ provider: 'ollama', model: 'gemma4:12b', isLocal: true });
    expect(resolveProviderFromEnv('auto')).toMatchObject({
      provider: 'ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      model: 'gemma4:12b',
      isLocal: true,
    });
    expect(process.env.OLLAMA_HOST).toBeUndefined();
  });

  it('picks an onboarded LM Studio server with its persisted URL', async () => {
    writeUserSettings({ provider: 'lmstudio', baseURL: 'http://127.0.0.1:1235/v1', model: 'qwen-local' });
    const { resolveProviderFromEnv } = await loadFactory();

    expect(resolveProviderFromEnv('auto')).toMatchObject({
      provider: 'lmstudio',
      baseUrl: 'http://127.0.0.1:1235/v1',
      model: 'qwen-local',
    });
  });

  it('keeps OLLAMA_HOST and OLLAMA_MODEL ahead of the persisted settings', async () => {
    writeUserSettings({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' });
    vi.stubEnv('OLLAMA_HOST', 'http://ollama.example.test:11434');
    vi.stubEnv('OLLAMA_MODEL', 'env-model');
    const { resolveProviderFromEnv } = await loadFactory();

    expect(resolveProviderFromEnv('auto')).toMatchObject({
      provider: 'ollama',
      baseUrl: 'http://ollama.example.test:11434/v1',
      model: 'env-model',
    });
  });

  it('does not carry the persisted model to an OLLAMA_HOST pointing elsewhere', async () => {
    writeUserSettings({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' });
    vi.stubEnv('OLLAMA_HOST', 'http://ollama.example.test:11434');
    const { resolveProviderFromEnv } = await loadFactory();
    const { fallbackData } = await import('../../src/config/model-fallbacks.js');

    expect(resolveProviderFromEnv('auto')).toMatchObject({
      provider: 'ollama',
      baseUrl: 'http://ollama.example.test:11434/v1',
      model: fallbackData.peerChatDefaults.ollama,
    });
  });

  it('changes nothing when no local provider was onboarded', async () => {
    writeUserSettings({ provider: 'grok', model: 'grok-x' });
    const { resolveProviderFromEnv } = await loadFactory();

    expect(resolveProviderFromEnv('auto')?.provider).toBe('agy-cli');
  });
});
