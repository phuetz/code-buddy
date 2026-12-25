/**
 * Price aliases, TOML role ids and fallback defaults are read when used.
 * A value set after the module has been imported (dotenv, a late home)
 * must be visible. operator-env-capture stays the first import of the CLI.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const directories: string[] = [];

afterEach(() => {
  delete process.env.ANTHROPIC_MODEL;
  delete process.env.CLAUDE_MODEL;
  delete process.env.CODEBUDDY_DYNAMIC_MODELS;
  delete process.env.CODEBUDDY_HOME;
  vi.resetModules();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('configuration read after import', () => {
  it('follows ANTHROPIC_MODEL set after the price and TOML modules load', async () => {
    vi.resetModules();
    delete process.env.ANTHROPIC_MODEL;
    delete process.env.CLAUDE_MODEL;
    delete process.env.CODEBUDDY_DYNAMIC_MODELS;
    const prices = await import('../../src/config/model-price-data.js');
    const toml = await import('../../src/config/toml-config.js');
    expect(prices.MODEL_ALIASES.sonnet).toBe('claude-sonnet-5-5');
    expect(toml.DEFAULT_CONFIG.models['claude-sonnet']?.model_id).toBe('claude-sonnet-5-5');

    process.env.ANTHROPIC_MODEL = 'claude-from-dotenv';
    expect(prices.MODEL_ALIASES.sonnet).toBe('claude-from-dotenv');
    expect(toml.DEFAULT_CONFIG.models['claude-sonnet']?.model_id).toBe('claude-from-dotenv');
  });

  it('follows a CODEBUDDY_HOME fallback overlay set after import', async () => {
    vi.resetModules();
    delete process.env.CODEBUDDY_HOME;
    const fallbacks = await import('../../src/config/model-fallbacks.js');
    expect(fallbacks.MODEL_DEFAULTS.xai).toBe('grok-code-fast-1');

    const home = mkdtempSync(join(tmpdir(), 'cb-fallback-overlay-'));
    directories.push(home);
    const folder = join(home, '.codebuddy', 'models');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'fallbacks.json'), JSON.stringify({
      defaults: { xai: 'grok-from-overlay' },
    }));
    process.env.CODEBUDDY_HOME = home;
    expect(fallbacks.MODEL_DEFAULTS.xai).toBe('grok-from-overlay');
  });
});
