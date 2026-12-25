import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { getConfigManager, resetConfigManager } from '../../src/config/toml-config.js';

it('loads advisor settings from the user TOML file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'advisor-config-'));
  try {
    const file = join(dir, 'config.toml');
    await writeFile(file, '[advisor]\nmodel="local-reviewer"\nbase_url="http://127.0.0.1:11434/v1"\napi_key_env="LOCAL_REVIEW_KEY"\nenabled=true\n');
    vi.stubEnv('CODEBUDDY_CONFIG', file);
    resetConfigManager();
    expect(getConfigManager().load().advisor).toEqual({ model: 'local-reviewer', base_url: 'http://127.0.0.1:11434/v1', api_key_env: 'LOCAL_REVIEW_KEY', enabled: true });
  } finally { resetConfigManager(); vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});
