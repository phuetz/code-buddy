import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveCommandProvider } from '../../src/commands/llm-provider-resolution.js';
import { rememberLaunch } from '../../src/providers/launch-connection.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

vi.mock('../../src/providers/xai-oauth.js', async (original) => ({ ...(await original<object>()), getValidXaiAccessToken: async () => 'jeton-xai' }));

const folder = makeTmpDir('alias-');
afterEach(async () => {
  await rememberLaunch({});
  vi.unstubAllEnvs();
  removeTmpDir(folder);
});

it('an alias of an xAI subscription works for a command without a session, whatever key is found first', async () => {
  const file = path.join(folder, 'config.toml');
  fs.writeFileSync(file, '[model_aliases.mon-grok]\nmodel = "grok-4-latest"\nprovider = "xai"\n');
  vi.stubEnv('CODEBUDDY_CONFIG', file);
  for (const name of ['GROK_API_KEY', 'XAI_API_KEY', 'GROK_BASE_URL', 'CODEBUDDY_PROVIDER']) vi.stubEnv(name, undefined);
  vi.stubEnv('OPENAI_API_KEY', 'cle-openai');
  await rememberLaunch({ model: 'mon-grok' });
  expect(resolveCommandProvider()).toMatchObject({ apiKey: 'jeton-xai', baseURL: 'https://api.x.ai/v1', model: 'grok-4-latest' });
});

it('takes the default of the provider whose address is typed, not the model of the one found first', async () => {
  for (const name of ['CODEBUDDY_PROVIDER', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL', 'GROK_API_KEY', 'XAI_API_KEY', 'OLLAMA_HOST']) vi.stubEnv(name, undefined);
  vi.stubEnv('GEMINI_API_KEY', 'test');
  await rememberLaunch({ baseUrl: 'https://api.openai.com/v1', apiKey: 'typed' });
  expect(resolveCommandProvider()).toEqual({ providerLabel: 'openai', apiKey: 'typed', baseURL: 'https://api.openai.com/v1', model: 'gpt-6.1-terra' });
  vi.stubEnv('OPENAI_MODEL', 'gpt-6-luna');
  expect(resolveCommandProvider()?.model).toBe('gpt-6-luna');
  expect(resolveCommandProvider({ explicitModel: 'tomorrow' })?.model).toBe('tomorrow');
});
