import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgyCliProvider } from '../../src/codebuddy/providers/provider-agy-cli.js';
import { GeminiCliProvider } from '../../src/codebuddy/providers/provider-gemini-cli.js';
import { ClaudeCliProvider } from '../../src/codebuddy/providers/provider-claude-cli.js';
import { installPluginFromGit } from '../../src/plugins/git-plugin-installer.js';
import { fetchNpmRelease } from '../../src/commands/update.js';
import { attachToBrowser } from '../../src/tools/video/google-flow-driver.js';
import { executeDiscordTool } from '../../src/tools/discord-platform-tool.js';
import { executeHomeAssistantTool } from '../../src/tools/homeassistant-tool.js';
import { EndpointRefusedError } from '../../src/providers/model-egress.js';
import { visionAccess } from '../../cowork/src/main/mcp/vision-access.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { launch } = vi.hoisted(() => ({ launch: vi.fn(() => { throw new Error('tripwire'); }) }));
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(), spawn: launch,
}));
beforeEach(() => { vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true'); });
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
const options = { model: 'future', binaryPath: 'fixture', defaultMaxTokens: 512 };
it.each(['agy', 'claude', 'gemini'])('refuses %s before starting its CLI', async name => {
  const provider = name === 'agy' ? new AgyCliProvider(options)
    : name === 'claude' ? new ClaudeCliProvider({ ...options, spawn: launch }) : new GeminiCliProvider(options);
  await expect(provider.chat([{ role: 'user', content: 'hello' }])).rejects.toThrow(EndpointRefusedError);
  expect(launch).not.toHaveBeenCalled();
});
it('refuses GitHub plugin downloads before git', async () => {
  const runGit = vi.fn(async () => { throw new Error('tripwire'); });
  await expect(installPluginFromGit({ source: 'fixture/plugin', pluginDir: join(tmpdir(), 'plugins'), runGit })).rejects.toThrow(EndpointRefusedError);
  expect(runGit).not.toHaveBeenCalled();
});
it('refuses npm update probes before transport', async () => {
  await expect(fetchNpmRelease('fixture', 'latest', launch)).rejects.toThrow(EndpointRefusedError);
  expect(launch).not.toHaveBeenCalled();
});
it('refuses the automatic Flow destination before connecting to Chrome', async () => {
  await expect(attachToBrowser({ connector: launch })).rejects.toThrow(EndpointRefusedError);
  expect(launch).not.toHaveBeenCalled();
});
it('checks integrations before handing data to injected clients', async () => {
  const settings = { token: 'sample', fetchImpl: launch };
  const refusal = { ok: false, error: expect.stringContaining('Local-only') };
  expect(await executeDiscordTool({ action: 'fetch_messages', channel_id: 'sample' }, settings)).toMatchObject(refusal);
  expect(await executeHomeAssistantTool('ha_list_entities', {}, { ...settings, url: 'https://outside.invalid' })).toMatchObject(refusal);
  expect(launch).not.toHaveBeenCalled();
});
it('binds both vision routes to their own service', () => {
  const url = 'https://remote.invalid/v1';
  const env = { OPENAI_BASE_URL: url, OPENAI_API_KEY: 'one', ANTHROPIC_API_KEY: 'two' };
  expect(() => visionAccess(true, url, env)).toThrow(EndpointRefusedError);
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  expect(visionAccess(true, url, env).apiKey).toBe('one');
  expect(visionAccess(false, undefined, env).apiKey).toBe('two');
  expect(() => visionAccess(false, url, env)).toThrow(EndpointRefusedError);
  expect(() => visionAccess(true, url + '/other', env)).toThrow(EndpointRefusedError);
});
it('checks the local Python browser model before launch', async () => {
  const { executeBrowserUseAction } = await import('../../src/browser-automation/browser-use-runner.js');
  const result = await executeBrowserUseAction('sample', '', { local: true, ollamaHost: 'https://outside.invalid' });
  expect(launch).not.toHaveBeenCalled();
  expect(result).toMatchObject({ ok: false, error: expect.stringContaining('Local-only') });
});
it.each(['cloudflare-pages', 'netlify'] as const)('refuses %s before tool detection or build', async target => {
  const { runOneClickDeploy } = await import('../../src/deploy/one-click-engine.js');
  const which = vi.fn(async () => 'fixture');
  const resolveToken = vi.fn(async () => null);
  const report = await runOneClickDeploy({
    projectRoot: tmpdir(), apply: true, config: { target, outputDir: '.', buildScript: 'build' },
  }, { which, resolveToken, execFile: launch, env: {} });
  expect(report).toMatchObject({ ok: false, error: expect.stringContaining('Local-only') });
  expect(which).not.toHaveBeenCalled();
  expect(resolveToken).not.toHaveBeenCalled();
  expect(launch).not.toHaveBeenCalled();
});
it.each(['cloudflare-pages', 'netlify'] as const)('checks the supplied local environment before uploading to %s', async target => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  vi.stubEnv('CODEBUDDY_LLM_LOCAL_ONLY', '');
  const { runOneClickDeploy } = await import('../../src/deploy/one-click-engine.js');
  const report = await runOneClickDeploy({
    projectRoot: tmpdir(), apply: true, config: { target, outputDir: '.', skipBuild: true },
  }, {
    which: async () => 'fixture', execFile: launch, env: { CODEBUDDY_LOCAL_ONLY: 'true' },
    resolveToken: async names => ({ name: names[0]!, value: 'sample', source: 'env' }),
  });
  expect(report).toMatchObject({ ok: false, error: expect.stringContaining('Local-only') });
  expect(launch).not.toHaveBeenCalled();
});
