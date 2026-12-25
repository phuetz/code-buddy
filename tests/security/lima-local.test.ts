import { afterEach, expect, it, vi } from 'vitest';

const launch = vi.hoisted(() => vi.fn(() => { throw new Error('unexpected launch'); }));
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn: launch, exec: launch,
}));
vi.mock('electron', () => ({ app: {} }));
vi.mock('../../cowork/src/main/utils/logger', () => ({ log: vi.fn(), logError: vi.fn() }));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each(['createLimaInstance', 'startLimaInstance'] as const)('refuses automatic image download before %s', async operation => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const { LimaBridge } = await import('../../cowork/src/main/sandbox/lima-bridge.js');
  await expect(LimaBridge[operation]()).rejects.toThrow('Local-only mode refuses sandbox installation');
  expect(launch).not.toHaveBeenCalled();
});
