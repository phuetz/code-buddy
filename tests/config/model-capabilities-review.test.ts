import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { refreshModels } from '../../src/config/model-discovery-cache.js';
import { resolveModelRole } from '../../src/config/model-role-resolver.js';
import { renderModelShow } from '../../src/commands/models-command.js';

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cb-capabilities-review-'));
  env = { HOME: home, CODEBUDDY_HOME: home, CODEBUDDY_PROVIDER: 'ollama',
    OLLAMA_HOST: 'http://127.0.0.1:12345', CODEBUDDY_DYNAMIC_MODELS: 'true' };
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(home, { recursive: true }); });

it('applique vision, tools et thinking natifs, y compris leurs absences explicites', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: [
    { name: 'qwen3.5-4b-ctx32k:latest', capabilities: ['completion', 'vision', 'tools', 'thinking'] },
    { name: 'gemma4:12b', capabilities: ['completion'] },
  ] }))));
  const result = await refreshModels({ provider: 'ollama', baseURL: env.OLLAMA_HOST!, env });
  expect(result.models.find(model => model.id.startsWith('qwen'))).toMatchObject({ vision: true, tools: true, reasoning: true });
  expect(result.models.find(model => model.id.startsWith('gemma'))).toMatchObject({ vision: false, tools: false, reasoning: false });
  expect(resolveModelRole('vision', { provider: 'ollama', env }).model).toBe('qwen3.5-4b-ctx32k:latest');
  const output = renderModelShow('qwen3.5-4b-ctx32k:latest', { env, configText: '' });
  expect(output).toContain('vision: true (découverte)');
  expect(output).toContain('outils: true (découverte)');
});

it('utilise les capacités d’un modèle inconnu et garde les surcharges utilisateur prioritaires', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: [
    { name: 'future-multimodal', capabilities: ['completion', 'vision'] },
  ] }))));
  await refreshModels({ provider: 'ollama', baseURL: env.OLLAMA_HOST!, env });
  expect(resolveModelRole('vision', { provider: 'ollama', env }).model).toBe('future-multimodal');
  expect(renderModelShow('future-multimodal', { env, configText: '[models.future-multimodal]\nvision = false\n' }))
    .toContain('vision: false (configuration)');
});

it('la capacité completion prime sur le mot image d’un alias Ollama conversationnel', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ models: [
    { name: 'image-dialogue:latest', capabilities: ['completion', 'vision'] },
  ] }))));
  await refreshModels({ provider: 'ollama', baseURL: env.OLLAMA_HOST!, env });
  expect(resolveModelRole('primary', { provider: 'ollama', env }).model).toBe('image-dialogue:latest');
});
