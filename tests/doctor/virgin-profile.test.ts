import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as ranking from '../../src/wizard/local-model-ranking.js';
import { runDoctorChecks } from '../../src/doctor/index.js';
import { runIntegrationChecks } from '../../src/doctor/integrations.js';
import { SettingsManager } from '../../src/utils/settings-manager.js';

function resetSettingsManager(): void {
  (SettingsManager as unknown as { instance?: SettingsManager }).instance = undefined;
}

describe('doctor on a virgin profile', () => {
  const homes: string[] = [];

  afterEach(() => {
    resetSettingsManager();
    for (const home of homes.splice(0)) {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        /* ignore */
      }
    }
  });

  it('does not write grok defaults or claim grok-code-fast-1 is the saved Ollama model', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gk32-doctor-virgin-'));
    homes.push(home);
    const previousHome = process.env.HOME;
    const previousOllama = process.env.OLLAMA_HOST;
    process.env.HOME = home;
    process.env.OLLAMA_HOST = 'http://127.0.0.1:11434';
    resetSettingsManager();

    try {
      const checks = await runDoctorChecks(home);
      const settingsPath = join(home, '.codebuddy', 'user-settings.json');
      expect(existsSync(settingsPath)).toBe(false);

      const ready = checks.find((check) => check.name === 'AI provider ready');
      expect(ready).toBeDefined();
      expect(ready!.message).not.toMatch(/grok-code-fast-1/);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousOllama === undefined) delete process.env.OLLAMA_HOST;
      else process.env.OLLAMA_HOST = previousOllama;
      resetSettingsManager();
    }
  });

  it('keeps an empty settings file intact and repairs a missing field using the saved tag', async () => {
    const tag = 'qwen3:4b-instruct';
    const home = mkdtempSync(join(tmpdir(), 'doctor-empty-settings-'));
    homes.push(home);
    const dir = join(home, '.codebuddy');
    const settings = join(dir, 'user-settings.json');
    mkdirSync(dir);
    writeFileSync(settings, '');
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.url === '/api/tags' ? {
        models: [{ name: tag, size: 2 ** 30 }, { name: 'qwen3:8b', size: 4 * 2 ** 30 }],
      } : { data: [] }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('OLLAMA_HOST', host);
    vi.stubEnv('LMSTUDIO_HOST', host);
    resetSettingsManager();

    async function readiness() {
      return (await runDoctorChecks(home)).find(check => check.name === 'AI provider ready');
    }

    try {
      // A replacement for a stale tag must fit in free RAM, unlike a saved tag.
      vi.spyOn(ranking, 'availableMemoryBytes').mockReturnValue(8 * 2 ** 30);
      const first = await readiness();
      expect(first?.message).toContain('settings field "model" is missing');
      expect(first?.message).toContain('settings field "defaultModel" is missing');
      await runIntegrationChecks(home, { noSubprocess: true });
      expect(readFileSync(settings, 'utf8')).toBe('');

      writeFileSync(settings, JSON.stringify({ provider: 'ollama', baseURL: host, model: tag, models: ['personal'] }));
      const partial = await readiness();
      expect(partial?.message).toContain('preserving the model already selected');
      expect(await partial?.fix?.()).toMatchObject({ success: true });
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toMatchObject({ model: tag, defaultModel: tag, models: ['personal'] });
      expect(await readiness()).toMatchObject({ status: 'ok' });

      // Another provider is saved: Ollama is only the runtime of this terminal.
      vi.stubEnv('LMSTUDIO_HOST', '');
      const other = { provider: 'grok', model: 'grok-4-latest', defaultModel: 'grok-4-latest' };
      writeFileSync(settings, JSON.stringify({ ...other, providerModels: { ollama: tag, vllm: 'served' } }));
      expect(await readiness()).toMatchObject({ status: 'ok' });
      writeFileSync(settings, JSON.stringify({ ...other, providerModels: { ollama: 'removed:1b', vllm: 'served' } }));
      const stale = await readiness();
      expect(stale?.message).toContain('"providerModels.ollama" points to removed:1b');
      expect(stale?.message).not.toContain('grok-4-latest');
      expect(await stale?.fix?.()).toMatchObject({ success: true });
      const repaired = JSON.parse(readFileSync(settings, 'utf8'));
      expect(repaired).toEqual({ ...other, providerModels: { ollama: expect.stringMatching(/^qwen3:/), vllm: 'served' } });
      expect(await readiness()).toMatchObject({ status: 'ok' });

      // The setup wizard names no provider: its address and its model stay too.
      const setup = { baseURL: 'https://api.x.ai/v1', model: 'grok-4-latest', theme: 'dark' };
      for (const kept of [{ providerModels: { ollama: 'removed:1b' } }, {}]) {
        writeFileSync(settings, JSON.stringify({ ...setup, ...kept }));
        expect(await (await readiness())?.fix?.()).toMatchObject({ success: true });
        expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ ...setup, providerModels: { ollama: expect.stringMatching(/^qwen3:/) } });
        expect(await readiness()).toMatchObject({ status: 'ok' });
      }

      // With its key saved too, it is the next connection: an Ollama found on the machine replaces nothing.
      vi.stubEnv('OLLAMA_HOST', '');
      vi.stubEnv('OLLAMA_BASE_URL', '');
      writeFileSync(settings, JSON.stringify({ ...setup, baseURL: 'https://service.invalid/v1', apiKey: 'test' }));
      expect(await readiness()).toEqual({ name: 'AI provider ready', status: 'ok', message: 'a key is saved for https://service.invalid/v1' });
      // The address changed since, and its key was left empty.
      const { getCredentialManager } = await import('../../src/security/credential-manager.js');
      getCredentialManager().setApiKey('test', 'https://service.invalid/v1');
      try {
        writeFileSync(settings, JSON.stringify({ baseURL: 'https://other.invalid/v1', model: 'served' }));
        expect(await readiness()).toMatchObject({ status: 'warn', message: expect.stringContaining('the saved key is the one of https://service.invalid/v1, not of the saved address https://other.invalid/v1') });
      } finally {
        getCredentialManager().deleteCredential('apiKey');
      }
      // Without its key, it stays saved as well.
      writeFileSync(settings, JSON.stringify({ baseURL: 'https://other.invalid/v1', model: 'served' }));
      expect(await readiness()).not.toHaveProperty('fix');
      vi.stubEnv('OLLAMA_HOST', host);
      // `--save-settings` keeps an address without a model: Ollama is only the runtime of this terminal.
      writeFileSync(settings, JSON.stringify({ baseURL: 'https://service.invalid/v1' }));
      expect(await (await readiness())?.fix?.()).toMatchObject({ success: true });
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toEqual({ baseURL: 'https://service.invalid/v1', providerModels: { ollama: expect.stringMatching(/^qwen3:/) } });

      // OLLAMA_BASE_URL names Ollama for this terminal as well as OLLAMA_HOST.
      vi.stubEnv('OLLAMA_HOST', '');
      vi.stubEnv('OLLAMA_BASE_URL', host);
      writeFileSync(settings, JSON.stringify(other));
      expect(await readiness()).toMatchObject({ fixable: true });
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
