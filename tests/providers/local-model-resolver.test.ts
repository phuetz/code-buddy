/**
 * Tests for src/providers/local-model-resolver.ts.
 *
 * The regression guarded here: `CODEBUDDY_PROVIDER=ollama buddy` used to send
 * a stale cloud model id (`grok-code-fast-1`) to the local Ollama server,
 * yielding a cryptic `404 model 'grok-code-fast-1' not found`. The resolver
 * must instead pick a model that is ACTUALLY installed, and — when none is —
 * surface a clear `ollama pull …` hint rather than a 404.
 */

import { describe, it, expect } from 'vitest';
import {
  chooseInstalledOllamaModel,
  ollamaTagsUrl,
  fetchOllamaTags,
  resolveInstalledOllamaModel,
  strictModelRefusalMessage,
  buildOllamaPullHint,
  DEFAULT_OLLAMA_MODEL,
} from '../../src/providers/local-model-resolver.js';

const INSTALLED = [
  'llama3:latest',
  'devstral-small-2:24b-instruct-2512-q4_K_M',
  'qwen2.5:3b-instruct',
  'gemma4:12b',
];

function fakeFetch(payload: unknown, init: { ok?: boolean; throws?: boolean } = {}): typeof fetch {
  return (async () => {
    if (init.throws) throw new Error('ECONNREFUSED');
    return {
      ok: init.ok ?? true,
      json: async () => payload,
    } as Response;
  }) as unknown as typeof fetch;
}

describe('chooseInstalledOllamaModel', () => {
  it('honors an exact requested tag when installed (case-insensitive)', () => {
    expect(chooseInstalledOllamaModel(INSTALLED, 'qwen2.5:3b-instruct')).toBe('qwen2.5:3b-instruct');
    expect(chooseInstalledOllamaModel(INSTALLED, 'QWEN2.5:3B-INSTRUCT')).toBe('qwen2.5:3b-instruct');
  });

  it('ignores a stale cloud slug and falls back to a coding model', () => {
    // The core regression: grok-code-fast-1 is NOT installed → never returned.
    const chosen = chooseInstalledOllamaModel(INSTALLED, 'grok-code-fast-1');
    expect(chosen).toBe('devstral-small-2:24b-instruct-2512-q4_K_M');
    expect(chosen).not.toBe('grok-code-fast-1');
  });

  it('ignores the advertised default when not installed, prefers a coder model', () => {
    // qwen2.5-coder:7b is the onboarding default but not pulled here.
    expect(chooseInstalledOllamaModel(INSTALLED, DEFAULT_OLLAMA_MODEL)).toBe(
      'devstral-small-2:24b-instruct-2512-q4_K_M',
    );
  });

  it('falls back to the first installed model when no coder model exists', () => {
    expect(chooseInstalledOllamaModel(['llama3:latest', 'gemma4:12b'], 'grok-code-fast-1')).toBe(
      'llama3:latest',
    );
  });

  it('returns null when nothing is installed', () => {
    expect(chooseInstalledOllamaModel([], 'grok-code-fast-1')).toBeNull();
    expect(chooseInstalledOllamaModel(['', '  '])).toBeNull();
  });
});

describe('ollamaTagsUrl', () => {
  it('strips a trailing /v1 and points at /api/tags', () => {
    expect(ollamaTagsUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/api/tags');
    expect(ollamaTagsUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434/api/tags');
    expect(ollamaTagsUrl('127.0.0.1:11434/v1/')).toBe('http://127.0.0.1:11434/api/tags');
  });
});

describe('fetchOllamaTags', () => {
  it('parses model names from an /api/tags response', async () => {
    const fetchImpl = fakeFetch({
      models: [{ name: 'llama3:latest' }, { model: 'devstral-small-2:24b' }],
    });
    expect(await fetchOllamaTags('http://127.0.0.1:11434/v1', { fetchImpl })).toEqual([
      'llama3:latest',
      'devstral-small-2:24b',
    ]);
  });

  it('returns null (unreachable) when the fetch throws', async () => {
    const fetchImpl = fakeFetch(null, { throws: true });
    expect(await fetchOllamaTags('http://127.0.0.1:11434/v1', { fetchImpl })).toBeNull();
  });

  it('returns null on a non-ok response', async () => {
    const fetchImpl = fakeFetch({}, { ok: false });
    expect(await fetchOllamaTags('http://127.0.0.1:11434/v1', { fetchImpl })).toBeNull();
  });
});

describe('resolveInstalledOllamaModel', () => {
  it('resolves a real installed model instead of the requested cloud slug', async () => {
    const fetchImpl = fakeFetch({ models: INSTALLED.map((name) => ({ name })) });
    const res = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: 'grok-code-fast-1',
      fetchImpl,
    });
    expect(res.reachable).toBe(true);
    expect(res.installedCount).toBe(INSTALLED.length);
    expect(res.model).toBe('devstral-small-2:24b-instruct-2512-q4_K_M');
  });

  // Relecture « première heure » (16/10/2026) : avec OLLAMA_HOST défini, buddy
  // saute l'assistant ; le modèle par défaut (qwen2.5-coder:7b) n'étant pas
  // installé, le repli prenait le premier tag de /api/tags, c'est-à-dire le plus
  // récemment modifié (un 4.7B). Il suit maintenant le classement de l'assistant.
  it('falls back to the wizard ranking, not the most recently pulled tag', async () => {
    const GiB = 1024 ** 3;
    const fetchImpl = fakeFetch({
      models: [
        { name: 'qwen3.5-4b-ctx32k:latest', size: 3389983751, details: { parameter_size: '4.7B' } },
        { name: 'qwen3:4b-instruct', size: 2497293819, details: { parameter_size: '4.0B' } },
        { name: 'nomic-embed-text:latest', size: 274302450, details: { parameter_size: '137M' } },
        { name: 'qwen3.8-ctx32k:latest', size: 17741861244, details: { parameter_size: '27.3B' } },
        { name: 'gemma4:12b', size: 7556508396, details: { parameter_size: '11.9B' } },
      ],
    });
    const res = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: DEFAULT_OLLAMA_MODEL,
      fetchImpl,
      availableMemoryBytes: 45 * GiB,
    });
    expect(res.model).toBe('gemma4:12b');
    expect(res.model).not.toBe('qwen3.5-4b-ctx32k:latest');

    const small = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: DEFAULT_OLLAMA_MODEL,
      fetchImpl,
      availableMemoryBytes: 12 * GiB,
    });
    expect(small.model).toBe('gemma4:12b');
  });

  // Relecture indépendante (17/10/2026) : un nom « coder » passait encore avant
  // le classement ; avec qwen2.5-coder:7b (sans appels d'outils déclarés) et le
  // 27B, le résolveur prenait le 7B alors que l'assistant classe le 27B premier.
  it('ranks before the coder-name heuristic when metadata is available', async () => {
    const GiB = 1024 ** 3;
    const fetchImpl = fakeFetch({
      models: [
        { name: 'qwen2.5-coder:7b', size: 4000000000, details: { parameter_size: '7B' } },
        { name: 'qwen3.8-ctx32k:latest', size: 18000000000, details: { parameter_size: '27.3B' } },
      ],
    });
    const res = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: 'missing-model',
      fetchImpl,
      availableMemoryBytes: 45 * GiB,
    });
    expect(res.model).toBe('qwen3.8-ctx32k:latest');

    // An explicit, installed choice of the user still wins.
    const explicit = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: 'qwen2.5-coder:7b',
      fetchImpl,
      availableMemoryBytes: 45 * GiB,
    });
    expect(explicit.model).toBe('qwen2.5-coder:7b');
  });

  it('reports reachable-but-empty (no models installed)', async () => {
    const fetchImpl = fakeFetch({ models: [] });
    const res = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: 'qwen2.5-coder:7b',
      fetchImpl,
    });
    expect(res).toEqual({ model: null, reachable: true, installedCount: 0 });
  });

  it('en mode strict, ne remplace pas le modèle demandé par un autre tag', async () => {
    const fetchImpl = fakeFetch({ models: INSTALLED.map((name) => ({ name })) });
    const res = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      requested: 'modele-demande',
      fetchImpl,
      strict: true,
    });
    expect(res.substitutionRefused).toBe(true);
    expect(res.model).toBeNull();
    expect(strictModelRefusalMessage('modele-demande')).toContain('No other model was substituted');
  });

  it('reports unreachable when the server is down', async () => {
    const fetchImpl = fakeFetch(null, { throws: true });
    const res = await resolveInstalledOllamaModel({
      baseURL: 'http://127.0.0.1:11434/v1',
      fetchImpl,
    });
    expect(res).toEqual({ model: null, reachable: false, installedCount: 0 });
  });
});

describe('buildOllamaPullHint', () => {
  it('tells the user to pull a model when the server is reachable but empty', () => {
    const hint = buildOllamaPullHint({
      baseURL: 'http://127.0.0.1:11434/v1',
      reachable: true,
      requested: 'qwen2.5-coder:7b',
    });
    expect(hint).toContain('ollama pull qwen2.5-coder:7b');
    expect(hint).not.toContain('grok');
    expect(hint).not.toContain('404');
  });

  it('tells the user to start Ollama when unreachable', () => {
    const hint = buildOllamaPullHint({ baseURL: 'http://127.0.0.1:11434/v1', reachable: false });
    expect(hint).toContain('not reachable');
    expect(hint).toContain('ollama serve');
    expect(hint).toContain(`ollama pull ${DEFAULT_OLLAMA_MODEL}`);
  });
});

it('reports a bounded installed list and a repair command without substituting', async () => {
  const result = await resolveInstalledOllamaModel({
    baseURL: 'http://localhost:11434', requested: 'absent', strict: true,
    fetchImpl: fakeFetch({ models: Array.from({ length: 11 }, (_, i) => ({ name: 'local-' + i })) }),
  });
  const message = strictModelRefusalMessage('absent', result.installed);
  expect(message).toContain('Installed: local-0');
  expect(message).not.toContain('local-5');
  expect(message).toContain('buddy provider model');
});
