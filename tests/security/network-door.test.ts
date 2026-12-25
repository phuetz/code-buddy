import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const modes = process.allowedNodeEnvironmentFlags.has('--use-env-proxy') ? [false, true] : [false];
it.each(modes)('refuses real clients before DNS or socket I/O (Node proxy %s)', proxy => {
  const localProxy = proxy ? 'http://127.0.0.1:8137' : '';
  const result = spawnSync(process.execPath, [...(proxy ? ['--use-env-proxy'] : []), '--import', 'tsx', 'tests/security/network-door.mjs'], {
    env: { ...process.env, NODE_OPTIONS: '', CODEBUDDY_LOCAL_ONLY: 'true', TSX_DISABLE_CACHE: '1',
      HTTP_PROXY: localProxy, HTTPS_PROXY: localProxy, ALL_PROXY: '', http_proxy: '', https_proxy: '', all_proxy: '' },
    encoding: 'utf8', timeout: 25000,
  });
  expect(result.status, result.stderr + result.stdout).toBe(0);
  expect(result.stdout.trim().split('\n').at(-1)).toBe('[]');
}, 30000);
