import { EmbeddedBrowser } from '../../src/browser/embedded-browser.js';
import { afterEach, expect, it, vi } from 'vitest';
import { SshSandbox } from '../../src/sandbox/ssh-sandbox.js';
import { executeScanVulnerabilities, scanDependencies } from '../../src/security/dependency-vuln-scanner.js';
import { downloadAudioWav, downloadVideoFile } from '../../src/tools/video/media-fetch.js';

const launch = vi.hoisted(() => vi.fn(() => { throw new Error('unexpected launch'); }));
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), execSync: launch, spawn: launch,
}));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it('refuses dependency audits before launching the package manager', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const error = 'Local-only mode refuses dependency vulnerability audit';
  expect(await executeScanVulnerabilities({ path: process.cwd() })).toMatchObject({ success: false, error });
  await expect(scanDependencies(process.cwd())).rejects.toThrow(error);
  expect(launch).not.toHaveBeenCalled();
});

it.each(['outside.invalid', '127.0.0.1', '::1', 'localhost'])('checks the SSH destination before probing the client (%s)', async host => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const probe = vi.fn(() => false);
  const sandbox = new SshSandbox({ hosts: { sample: { host } }, defaultHost: 'sample', hasSshClient: probe, spawn: launch });
  const result = await sandbox.execute('pwd');
  const remote = host === 'outside.invalid';
  expect(result).toMatchObject({ success: false, error: remote ? 'Local-only mode refuses remote SSH sandbox' : 'SSH client is not available on this machine' });
  expect(probe).toHaveBeenCalledTimes(remote ? 0 : 1);
  expect(launch).not.toHaveBeenCalled();
});

it.each([downloadAudioWav, downloadVideoFile])('honours injected and process local mode before media discovery (%s)', async download => {
  for (const injected of [true, false]) {
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', injected ? undefined : 'true');
    const env = injected ? { CODEBUDDY_LLM_LOCAL_ONLY: 'true' } : {};
    expect(await download('sample', '.', { which: launch, spawn: launch, env }))
      .toEqual({ error: 'Local-only mode refuses yt-dlp downloads' });
    expect(launch).not.toHaveBeenCalled();
  }
});

it('allows a declared loopback destination with SSH client configuration disabled', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const sandbox = new SshSandbox({
    hosts: { local: { host: '127.0.0.1' } }, defaultHost: 'local', hasSshClient: () => true,
    evaluatePolicy: () => ({ action: 'allow', reason: 'fixture' }), spawn: launch,
  });
  await sandbox.execute('pwd');
  expect(launch).toHaveBeenCalledWith('ssh', expect.arrayContaining(['-F', 'none', '127.0.0.1']));
});

it.each(['https://outside.invalid', 'http://localhost'])('refuses direct screenshots before any launch in local mode (%s)', async url => {
  const browser = new EmbeddedBrowser();
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  await expect(browser.takeScreenshot(url)).rejects.toThrow(/Local-only mode/);
  expect(launch).not.toHaveBeenCalled();
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'false');
  await expect(browser.takeScreenshot(url)).rejects.toThrow('unexpected launch');
  expect(launch).toHaveBeenCalledWith('wkhtmltoimage', expect.arrayContaining([url]));
});

it('refuses the public installer runner itself in local mode', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const { runInherited } = await import('../../src/wizard/ollama-install.js');
  expect(await runInherited('fixture', [])).toBeNull();
  expect(launch).not.toHaveBeenCalled();
});

it('propagates a refusal at the audit launcher after the initial check passed', async () => {
  const policy = await import('../../src/providers/model-egress.js');
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const check = vi.spyOn(policy, 'checkAutomaticNetwork').mockImplementationOnce(() => {});
  try {
    await expect(scanDependencies(process.cwd())).rejects.toThrow('Local-only mode refuses dependency vulnerability audit');
    expect(check).toHaveBeenCalledTimes(2);
    expect(launch).not.toHaveBeenCalled();
  } finally { check.mockRestore(); }
});
