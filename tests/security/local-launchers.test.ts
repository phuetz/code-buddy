import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loginXai } from '../../src/commands/login-xai.js';
import { runGuiInstall } from '../../src/desktop/installer.js';

const launch = vi.hoisted(() => vi.fn(() => { throw new Error('unexpected launch'); }));
vi.mock('open', () => ({ default: launch }));
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn: launch,
}));
vi.mock('../../src/utils/optional-peer.js', async original => ({
  ...await original<typeof import('../../src/utils/optional-peer.js')>(), importOptionalPeer: launch,
}));
vi.mock('electron', () => ({ app: {} }));
vi.mock('../../cowork/src/main/utils/logger', () => ({ log: vi.fn(), logError: vi.fn() }));
vi.mock('../../cowork/src/main/skills/plugin-registry-store', () => ({ pluginRegistryStore: {} }));
vi.mock('../../cowork/src/main/skills/plugin-catalog-service', () => ({ PluginCatalogService: class {} }));

beforeEach(() => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  vi.stubGlobal('fetch', launch);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each([undefined, 'sample'])('refuses xAI login before discovery, browsing or exchange (code=%s)', async code => {
  const io = { stdout: vi.fn(), error: vi.fn(), code };
  await expect(loginXai(io)).rejects.toThrow('Local-only mode refuses browser login');
  expect(io.error).toHaveBeenCalledWith(expect.stringContaining('Local-only mode refuses browser login'));
  expect(launch).not.toHaveBeenCalled();
});

it('refuses the GUI installer before npm or Electron', () => {
  expect(() => runGuiInstall({
    projectRoot: process.cwd(), platform: 'linux', exists: file => !file.endsWith('node_modules'),
    isFile: () => false, run: launch, electronExecutable: () => null, log: vi.fn(),
  })).toThrow('Local-only mode refuses GUI installation');
  expect(launch).not.toHaveBeenCalled();
});

it('refuses marketplace installation before the catalogue and plugin CLI', async () => {
  const { PluginRuntimeService } = await import('../../cowork/src/main/skills/plugin-runtime-service.js');
  const service = new PluginRuntimeService({ listAnthropicPlugins: launch } as never, launch);
  await expect(service.install('sample')).rejects.toThrow('Local-only mode refuses plugin download');
  expect(launch).not.toHaveBeenCalled();
});

it('refuses the managed browser before loading its SDK', async () => {
  const { runHermesBrowserBackendSmoke } = await import('../../src/agent/hermes-browser-backends.js');
  const result = await runHermesBrowserBackendSmoke({ backendId: 'browserbase',
    env: { BROWSERBASE_API_KEY: 'sample', BROWSERBASE_PROJECT_ID: 'sample' } });
  expect(result).toMatchObject({ status: 'blocked', output: 'Local-only mode refuses Browserbase' });
  expect(launch).not.toHaveBeenCalled();
});

it('refuses npm in generated projects but permits offline generation', async () => {
  const { getTemplateEngine } = await import('../../src/templates/project-scaffolding.js');
  const outputDir = mkdtempSync(join(tmpdir(), 'offline-template-'));
  const opts = { outputDir, template: 'react-ts', projectName: 'sample', variables: {}, skipGit: true };
  try {
    await expect(getTemplateEngine().generate(opts)).rejects.toThrow('Local-only mode refuses dependency installation');
    expect((await getTemplateEngine().generate({ ...opts, projectName: 'offline', skipInstall: true })).success).toBe(true);
    expect(launch).not.toHaveBeenCalled();
  } finally { rmSync(outputDir, { recursive: true, force: true }); }
});
