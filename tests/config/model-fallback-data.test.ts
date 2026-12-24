import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import shipped from '../../src/config/data/fallbacks.json' with { type: 'json' };
import providerModels from '../../src/config/data/provider-models.json' with { type: 'json' };
import { loadFallbackData } from '../../src/config/model-fallback-data.js';
import { logger } from '../../src/utils/logger.js';

const temporaryDirectories: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it('merges a user provider override without dropping other defaults', () => {
  const home = mkdtempSync(join(tmpdir(), 'model-fallback-'));
  temporaryDirectories.push(home);
  const folder = join(home, '.codebuddy', 'models');
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, 'fallbacks.json'),
    JSON.stringify({
      defaults: { openai: 'modele-personnel' },
      roles: { fast: { openai: 'modele-rapide-personnel' } },
      geminiFallbackChain: ['modele-video-personnel'],
    })
  );
  const data = loadFallbackData({ HOME: home });
  expect(data.defaults.openai).toBe('modele-personnel');
  expect(data.defaults.xai).toBe('grok-code-fast-1');
  expect(data.roles.fast.openai).toBe('modele-rapide-personnel');
  expect(data.roles.reasoning.openai).toBe('gpt-6.2-sol');
  expect(data.geminiFallbackChain).toEqual(['modele-video-personnel']);
});

it.each([
  ['a wrong type', JSON.stringify({ defaults: { openai: 42 } })],
  ['an unknown key', JSON.stringify({ defaults: { openia: 'modele' } })],
  ['an empty list', JSON.stringify({ geminiFallbackChain: [] })],
  ['an invalid seat after a valid default', JSON.stringify({
    defaults: { openai: 'custom' },
    mixtureReferences: { code: ['valid', ''] },
  })],
  ['a list instead of an object', '[]'],
  ['unreadable JSON', '{ "defaults": '],
  ['a directory instead of a file', null],
])(
  'ignores the whole override with one warning for %s, never changing a default silently',
  (_case, content) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const home = mkdtempSync(join(tmpdir(), 'model-fallback-'));
    temporaryDirectories.push(home);
    const folder = join(home, '.codebuddy', 'models');
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'fallbacks.json');
    if (content === null) mkdirSync(file);
    else writeFileSync(file, content);
    const data = loadFallbackData({ HOME: home });
    expect(data).toMatchObject(shipped);
    expect(data.defaults.xai).toBe(providerModels.grok.defaultModel);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(file);
  }
);

it('avertit une seule fois lors de l’import des defaults', async () => {
  const home = mkdtempSync(join(tmpdir(), 'fallback-import-'));
  temporaryDirectories.push(home);
  mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
  writeFileSync(join(home, '.codebuddy', 'models', 'fallbacks.json'), '{');
  vi.stubEnv('CODEBUDDY_HOME', home);
  vi.resetModules();
  const { logger: freshLogger } = await import('../../src/utils/logger.js');
  const warn = vi.spyOn(freshLogger, 'warn').mockImplementation(() => undefined);
  await import('../../src/config/model-defaults.js');
  expect(warn).toHaveBeenCalledTimes(1);
});
