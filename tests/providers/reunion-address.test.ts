import { afterEach, expect, it, vi } from 'vitest';
import { createModelsCommand } from '../../src/commands/models-command.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('treats a refresh URL as a flag even with a named provider', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'provider-only');
  vi.stubEnv('CODEBUDDY_MODEL_CATALOG', 'off');
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ data: [{ id: 'sun' }] }));
  vi.stubGlobal('fetch', fetcher);
  await createModelsCommand().parseAsync(['refresh', 'openai', '--force', '--base-url', 'https://other.invalid/v1'], { from: 'user' });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toBeNull();
});
