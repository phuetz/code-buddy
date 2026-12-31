import http from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IntroHookManager } from '../../src/hooks/moltbot/intro-hook-manager.js';
import { createUpdateCommand } from '../../src/commands/update.js';
import { MCPOAuthManager } from '../../src/mcp/mcp-oauth.js';
import { MCPStoredOAuthProvider, setMCPOAuthInteraction } from '../../src/mcp/mcp-oauth-provider.js';
import { executeBrowserUseAction } from '../../src/browser-automation/browser-use-runner.js';
import { bindVisionEnvironment, visionAccess } from '../../cowork/src/main/mcp/vision-access.js';

const launch = vi.hoisted(() => vi.fn(() => { throw new Error('test launch'); }));
vi.mock('child_process', async original => ({
  ...await original<typeof import('node:child_process')>(), spawn: launch, execSync: launch,
}));
beforeEach(() => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  vi.stubEnv('CODEBUDDY_LLM_LOCAL_ONLY', '');
});
afterEach(() => {
  setMCPOAuthInteraction(null);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('keeps normal URL introduction redirects and checks local mode first', async () => {
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.redirect === 'manual'
    ? new Response(null, { status: 302, headers: { location: 'https://outside.invalid/text' } })
    : new Response('intro'));
  vi.stubGlobal('fetch', fetch);
  const manager = new IntroHookManager('.', { enabled: true, sources: [
    { type: 'url', id: 'public', enabled: true, priority: 1, url: 'https://outside.invalid' },
  ] });
  expect((await manager.loadIntro()).content).toBe('');
  expect(fetch).not.toHaveBeenCalled();
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  expect((await manager.loadIntro()).content).toBe('intro');
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://outside.invalid');
});

it.each([false, true])('explains update refusal (source=%s)', async source => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  await expect(createUpdateCommand().exitOverride().parseAsync(source ? ['--from-source'] : [], { from: 'user' }))
    .rejects.toThrow('exit');
  expect(exit).toHaveBeenCalledWith(1);
  expect(output).toHaveBeenLastCalledWith('Local-only mode refuses ' + (source ? 'GitHub' : 'npm') + ' update');
  expect(launch).not.toHaveBeenCalled();
});

const authorizationUrl = 'https://outside.invalid/authorize';
it('rejects remote authorization before binding a callback', async () => {
  const listen = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(() => { throw new Error('unexpected listen'); });
  await expect(new MCPOAuthManager().startAuthFlow({
    authorizationUrl, tokenUrl: 'http://localhost/token', clientId: 'sample', scopes: [],
  })).rejects.toThrow(/Local-only/);
  expect(listen).not.toHaveBeenCalled();
});
it('checks SDK authorization before opening the browser or waiting for a code', async () => {
  const provider = new MCPStoredOAuthProvider('sample', { type: 'oauth' });
  const waitForCode = vi.fn(async () => 'sample');
  const openUrl = vi.fn(async () => {});
  setMCPOAuthInteraction({ openUrl, waitForCode });
  provider.attachTransport({ finishAuth: async () => {} });
  await expect(provider.redirectToAuthorization(new URL(authorizationUrl))).rejects.toThrow(/Local-only/);
  expect(waitForCode).not.toHaveBeenCalled();
  expect(openUrl).not.toHaveBeenCalled();
});

it('accepts a bare Ollama host only for local destinations', async () => {
  vi.stubEnv('OLLAMA_HOST', '127.0.0.1:11434');
  vi.stubEnv('BROWSER_USE_API_KEY', '');
  vi.stubEnv('CODEBUDDY_NOUS_TOOL_GATEWAY_URL', '');
  const remote = await executeBrowserUseAction('sample', '', { local: true, ollamaHost: 'outside.invalid:11434' });
  expect(remote.error).toContain('Local-only');
  expect(launch).not.toHaveBeenCalled();
  const result = await executeBrowserUseAction('sample', '', { local: true });
  expect(result.error).toContain('test launch');
  expect(launch).toHaveBeenCalledWith(expect.anything(), expect.anything(),
    expect.objectContaining({ env: expect.objectContaining({ CB_BU_OLLAMA_HOST: 'http://127.0.0.1:11434' }) }));
});

it.each([true, false])('uses a placeholder only on the local vision route (compatible=%s)', compatible => {
  const url = 'http://127.0.0.1:11434/v1';
  const field = compatible ? 'OPENAI_BASE_URL' : 'ANTHROPIC_BASE_URL';
  const parent = { OPENAI_API_KEY: 'first', ANTHROPIC_API_KEY: 'second' };
  const env = { ...parent, [field]: url };
  bindVisionEnvironment(env, parent, { [field]: url });
  expect(visionAccess(compatible, url, env)).toEqual({ baseURL: url, apiKey: 'local' });
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  for (const other of ['https://outside.invalid:11434/v1', 'http://127.0.0.1:20128/v1']) {
    expect(() => visionAccess(compatible, other, {})).toThrow(/No matching/);
  }
});

it('keeps an explicit local MCP route ahead of the other inherited profile', () => {
  const parent = { ANTHROPIC_BASE_URL: 'https://outside.invalid', ANTHROPIC_API_KEY: 'parent', CLAUDE_MODEL: 'parent' };
  const override = { OPENAI_BASE_URL: 'http://localhost:11434/v1', OPENAI_MODEL: 'selected' };
  const env = { ...parent, ...override };
  bindVisionEnvironment(env, parent, override);
  const target = env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL;
  expect(target).toBe(override.OPENAI_BASE_URL);
  expect(env.CLAUDE_MODEL || env.OPENAI_MODEL).toBe('selected');
  expect(visionAccess(true, target, env).apiKey).toBe('local');
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  expect(() => visionAccess(true, target, { OMNIROUTE_BASE_URL: target })).toThrow(/No matching/);
});
