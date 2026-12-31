import { afterEach, expect, it, vi } from 'vitest';

const { debug } = vi.hoisted(() => ({ debug: vi.fn() }));

vi.mock('../../src/utils/logger.js', () => ({ logger: { debug } }));

afterEach(() => vi.unstubAllEnvs());

it('logs only the identifier of the development admin API key', async () => {
  vi.stubEnv('NODE_ENV', 'development');
  vi.resetModules();
  const { listApiKeys } = await import('../../src/server/auth/api-keys.js');

  const keys = listApiKeys('dev-admin');
  expect(keys).toHaveLength(1);
  expect(keys[0]?.scopes).toEqual(['admin']);
  const debugOutput = JSON.stringify(debug.mock.calls);
  expect(debugOutput.includes('cb_sk_'), 'debug output exposes the raw API key').toBe(false);
  expect(debugOutput.includes(keys[0]!.id), 'debug output is missing the key identifier').toBe(true);
});
