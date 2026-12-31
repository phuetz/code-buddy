/**
 * Banc de la première heure v2 (19/10) : après `buddy onboard` sur un Ollama
 * distant, `buddy doctor` sondait encore 127.0.0.1:11434 et
 * annonçait « running · 11 models » — un autre serveur que celui configuré.
 * Sans OLLAMA_HOST, la sonde suit l'hôte enregistré par onboard ; une
 * variable explicite reste prioritaire.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const saved = vi.hoisted(() => ({ settings: undefined as Record<string, unknown> | undefined }));

vi.mock('../../src/utils/settings-manager.js', () => ({
  getSettingsManager: () => ({ readUserSettingsIfPresent: () => saved.settings }),
}));

import { detectOllama, resolveOllamaProbeHost } from '../../src/wizard/environment-detection.js';

describe('Ollama probe host', () => {
  let probed: string[];

  beforeEach(() => {
    probed = [];
    vi.stubEnv('OLLAMA_HOST', '');
    vi.stubEnv('OLLAMA_BASE_URL', '');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      probed.push(String(url));
      return new Response(JSON.stringify({ models: [{ name: 'qwen3.8:27b' }] }), { status: 200 });
    });
  });

  afterEach(() => {
    saved.settings = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('probes the Ollama host saved by onboard when OLLAMA_HOST is unset', async () => {
    saved.settings = { provider: 'ollama', baseURL: 'http://ollama-distant.example:11434/v1' };
    const cap = await detectOllama();
    expect(probed).toEqual(['http://ollama-distant.example:11434/api/tags']);
    expect(cap.baseURL).toBe('http://ollama-distant.example:11434/v1');
    expect(cap.available).toBe(true);
  });

  it('lets an explicit OLLAMA_HOST win over the saved host', () => {
    expect(resolveOllamaProbeHost({ OLLAMA_HOST: 'http://hote-explicite.example:11434' }, 'http://hote-enregistre.example:11434/v1'))
      .toBe('http://hote-explicite.example:11434');
  });

  it('ignores a saved baseURL that belongs to another provider', async () => {
    saved.settings = { provider: 'grok', baseURL: 'https://api.x.ai/v1' };
    await detectOllama();
    expect(probed).toEqual(['http://127.0.0.1:11434/api/tags']);
  });

  it('falls back to the local default without settings', async () => {
    await detectOllama();
    expect(probed).toEqual(['http://127.0.0.1:11434/api/tags']);
  });
});
