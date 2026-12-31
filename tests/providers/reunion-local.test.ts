import { afterEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { getSettingsManager } from '../../src/utils/settings-manager.js';
import { createServerAgent, listServerModels } from '../../src/server/agent-adapter.js';
import { refreshModelChoices } from '../../src/config/model-choices.js';
import { fetchOllamaTags } from '../../src/providers/local-model-resolver.js';
import { probeLocalRuntimeContext } from '../../src/config/local-runtime-context.js';

vi.mock('../../src/agent/codebuddy-agent.js', () => ({
  CodeBuddyAgent: class {
    constructor(_key: string, _address: string, public model: string) {}
  },
}));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const baseURL = 'http://127.0.0.1:11434/v1';
const reply = () => Promise.resolve(Response.json({ models: [{ name: 'other:latest' }] }));

it('retains the saved Ollama model even if only another tag answers', async () => {
  vi.spyOn(getSettingsManager(), 'readUserSettingsIfPresent').mockReturnValue({
    provider: 'ollama', baseURL, model: 'personal:latest',
  } as never);
  vi.stubGlobal('fetch', reply);
  expect(listServerModels()[0]?.id).toBe('personal:latest');
  expect(await createServerAgent()).toMatchObject({ model: 'personal:latest' });
});

it('does not probe Ollama outside the machine', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const fetchImpl = vi.fn(reply);
  await fetchOllamaTags('http://runtime.local:11434', { fetchImpl });
  expect(fetchImpl).not.toHaveBeenCalled();
});

it('reads the new model back from the same isolated menu cache', async () => {
  vi.stubGlobal('fetch', reply);
  const result = await refreshModelChoices({ apiKey: 'ollama', baseURL, model: 'personal:latest' },
    { CODEBUDDY_HOME: join(process.env.HOME!, 'other') });
  expect(result.models).toEqual(['personal:latest', 'other:latest']);
});

it('discards an impossible local runtime context', async () => {
  const fetchImpl = vi.fn(async () => Response.json({ model_info: { 'fixture.context_length': Number.MAX_SAFE_INTEGER } }));
  expect(await probeLocalRuntimeContext({ baseURL, model: 'sun', fetchImpl })).toBeNull();
});
