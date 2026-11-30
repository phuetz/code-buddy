/**
 * Same contract as agent-adapter-onboarded-provider.test.ts, but through the
 * actual environment detector: the server resolves its provider on every
 * request (/v1/models, then each chat session), so the onboarded resolution
 * must not leave state (OLLAMA_HOST) that turns the next call into an
 * env-detected Ollama with the catalogue default model. Live trial 21/11:
 * GET /v1/models listed gemma4:12b, then POST /api/chat sent qwen3:8b → 404.
 */
import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RUNTIME_PROVIDER_CATALOG } from '../../src/providers/provider-catalog.js';
import { createIsolatedHome } from '../helpers/isolated-home.js';

const home = createIsolatedHome('agent-adapter-onboarded-real');

describe('server agent config — onboarded provider through the env detector', () => {
  beforeEach(() => {
    home.enter();
    const names = new Set<string>(['CODEBUDDY_PROVIDER']);
    for (const entry of RUNTIME_PROVIDER_CATALOG) {
      for (const name of [...entry.apiKeyEnvKeys, ...entry.baseUrlEnvKeys, ...entry.modelEnvKeys]) names.add(name);
    }
    for (const name of names) vi.stubEnv(name, undefined as unknown as string);
    const dir = path.join(home.path, '.codebuddy');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'user-settings.json'),
      JSON.stringify({ provider: 'ollama', baseURL: 'http://127.0.0.1:11434/v1', model: 'gemma4:12b' }),
      { mode: 0o600 },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    home.leave();
  });

  it('resolves the same onboarded model on every call', async () => {
    vi.resetModules();
    const { resolveServerAgentConfig, listServerModels } = await import('../../src/server/agent-adapter.js');

    expect(listServerModels()[0]).toMatchObject({ id: 'gemma4:12b', owned_by: 'ollama' });
    expect(resolveServerAgentConfig().model).toBe('gemma4:12b');
    expect(resolveServerAgentConfig().model).toBe('gemma4:12b');
    expect(process.env.OLLAMA_HOST).toBeUndefined();
  });
});
