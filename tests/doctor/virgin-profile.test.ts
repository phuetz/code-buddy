import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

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
      const first = await readiness();
      expect(first?.message).toContain('settings field "model" is missing');
      expect(first?.message).toContain('settings field "defaultModel" is missing');
      await runIntegrationChecks(home, { noSubprocess: true });
      expect(readFileSync(settings, 'utf8')).toBe('');

      writeFileSync(settings, JSON.stringify({ provider: 'ollama', baseURL: host, model: tag }));
      const partial = await readiness();
      expect(partial?.message).toContain('preserving the model already selected');
      expect(await partial?.fix?.()).toMatchObject({ success: true });
      expect(JSON.parse(readFileSync(settings, 'utf8'))).toMatchObject({ model: tag, defaultModel: tag });
      expect(await readiness()).toMatchObject({ status: 'ok' });
    } finally {
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
