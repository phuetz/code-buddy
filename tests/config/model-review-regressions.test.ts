import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshModels } from '../../src/config/model-discovery-cache.js';
import { resolveModelRole } from '../../src/config/model-role-resolver.js';

describe('relecture modèles : sélection conversationnelle', () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'cb-model-review-'));
    env = { HOME: home, CODEBUDDY_HOME: home, CODEBUDDY_DYNAMIC_MODELS: 'true' };
  });
  afterEach(() => { vi.unstubAllGlobals(); rmSync(home, { recursive: true }); });

  const roles = ['primary', 'fast', 'companion', 'a2a'];
  it('exclut audio, embedding, image, rerank et modération du catalogue compatible OpenAI', async () => {
    const target = { provider: 'openai', baseURL: 'http://127.0.0.1:12345/v1', env };
    const ids = ['whisper-1', 'tts-1', 'text-embedding-3-large', 'omni-moderation-latest',
      'rerank-v3', 'gpt-image-1', 'gpt-4o', 'o4-mini'];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: ids.map(id => ({ id })) }))));
    await refreshModels(target);
    for (const role of roles) {
      const selected = resolveModelRole(role, target);
      expect(['gpt-4o', 'o4-mini']).toContain(selected.model);
      expect(selected.source).toBe('discovered');
    }
  });
  it('exclut nomic-embed-text du catalogue Ollama commun de la revue', async () => {
    const target = { provider: 'ollama', baseURL: 'http://127.0.0.1:12345/v1', env };
    const ids = ['gemma4:12b', 'llama3.1:8b', 'nomic-embed-text:latest'];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: ids.map(name => ({ name })) }))));
    await refreshModels(target);
    for (const role of roles) expect(['gemma4:12b', 'llama3.1:8b']).toContain(resolveModelRole(role, target).model);
  });
  it('utilise les capacités Ollama pour exclure un embedding au nom opaque', async () => {
    const target = { provider: 'ollama', baseURL: 'http://127.0.0.1:12345/v1', env };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: [
      { name: 'z-modele-opaque', capabilities: ['embedding'] },
      { name: 'a-conversation', capabilities: ['completion'] },
    ] }))));
    await refreshModels(target);
    for (const role of roles) expect(resolveModelRole(role, target).model).toBe('a-conversation');
  });
  it('préfère une capacité chat connue à un identifiant opaque plus grand et conserve les choix explicites', async () => {
    const target = { provider: 'openai', baseURL: 'http://127.0.0.1:12345/v1', env };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [
      { id: 'zz-inconnu' }, { id: 'gpt-4o' }, { id: 'whisper-1' },
    ] }))));
    await refreshModels(target);
    expect(resolveModelRole('primary', target).model).toBe('gpt-4o');
    expect(resolveModelRole('primary', { ...target, explicit: 'whisper-1' }).model).toBe('whisper-1');
  });
  it('annonce un repli si le catalogue ne contient que des modèles non conversationnels', async () => {
    const target = { provider: 'ollama', baseURL: 'http://127.0.0.1:12345/v1', env };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: [{ name: 'nomic-embed-text:latest' }] }))));
    await refreshModels(target);
    expect(resolveModelRole('primary', target).source).toBe('fallback');
  });
});
