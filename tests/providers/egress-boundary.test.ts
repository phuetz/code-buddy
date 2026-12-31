import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import axios from 'axios';
import { WebSearchTool } from '../../src/tools/web-search.js';
import { createCopilotProvider } from '../../src/plugins/bundled/copilot-provider.js';
import { GemmaProviderPlugin } from '../../src/plugins/bundled/gemma-provider.js';
import { guardedModelFetch } from '../../src/providers/address-key.js';
import { TailscaleManager } from '../../src/integrations/tailscale.js';
import { listOllamaModels } from '../../cowork/src/main/config/ollama-api';
import { listLmStudioModels } from '../../cowork/src/main/config/lmstudio-api';
import { runDiagnostics } from '../../cowork/src/main/config/api-diagnostics';

const lookup = vi.hoisted(() => vi.fn().mockRejectedValue(new Error('unexpected DNS')));
vi.mock('dns', () => ({ promises: { lookup } }));
vi.mock('../../cowork/src/main/config/config-store', () => ({ configStore: {}, PROVIDER_PRESETS: {} }));
vi.mock('../../cowork/src/main/claude/claude-sdk-one-shot', () => ({ probeWithClaudeSdk: vi.fn() }));
vi.mock('../../cowork/src/main/utils/logger', () => ({ log: vi.fn(), logWarn: vi.fn() }));
const meshHost = [100, 90, 45, 12].join('.');
const remote = `http://${meshHost}:11434/v1`;
const transport = vi.fn(async () => Response.json({ data: [{ id: 'fixture' }] }));
beforeEach(() => {
  vi.stubGlobal('fetch', transport);
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it.each([listOllamaModels, listLmStudioModels])('checks local lists before sending a key %s', async list => {
  await expect(list({ baseUrl: remote, apiKey: 'fixture' })).rejects.toThrow(/local.only/i);
  expect(transport).not.toHaveBeenCalled();
  await list({ baseUrl: 'http://127.0.0.1:11435/v1' });
  expect(transport).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ redirect: 'manual' }));
});

it('refuses Cowork diagnostics before DNS', async () => {
  await expect(runDiagnostics({ provider: 'openai', baseUrl: remote, apiKey: 'fixture', model: 'sun' })).rejects.toThrow(/local.only/i);
  expect(lookup).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it('does not contact a Tailscale peer', async () => {
  const manager = TailscaleManager.getInstance();
  vi.spyOn(manager as never, 'readStatusPayload').mockResolvedValue({
    Peer: { peer: { Online: true, HostName: 'peer', TailscaleIPs: [new URL(remote).hostname] } },
  } as never);
  expect(await manager.discoverOllamaPeers()).toEqual([]);
  expect(transport).not.toHaveBeenCalled();
});

it('refuses Perplexity before axios', async () => {
  vi.stubEnv('PERPLEXITY_API_KEY', 'fixture');
  const post = vi.spyOn(axios, 'post').mockResolvedValue({ data: {} });
  await expect(new WebSearchTool().searchPerplexity('test')).rejects.toThrow(/local.only/i);
  expect(post).not.toHaveBeenCalled();
});

it.each(['copilot', 'gemma'])('refuses the %s plugin before transport', async name => {
  vi.stubEnv('GITHUB_COPILOT_TOKEN', 'fixture');
  vi.stubEnv('GEMINI_API_KEY', 'fixture');
  const provider = name === 'gemma' ? new GemmaProviderPlugin() : createCopilotProvider()!;
  await expect(provider.chat!([{ role: 'user', content: 'hello' }])).rejects.toThrow(/local.only/i);
  expect(transport).not.toHaveBeenCalled();
});

it('rejects a redirect even if an injected transport ignores redirect mode', async () => {
  const send = vi.fn(async () => Response.redirect('https://outside.invalid'));
  await expect(guardedModelFetch(send)('http://localhost:11434', { redirect: 'follow' })).rejects.toThrow(/redirect refused \(HTTP 302\)/i);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]).toEqual(['http://localhost:11434', { redirect: 'manual' }]);
});

it.each([301, 302, 303, 307, 308])('exposes only the refused HTTP %i to manual probes', async status => {
  const cancel = vi.fn();
  const response = new Response(new ReadableStream({ cancel }), {
    status, headers: { Location: 'https://outside.invalid/private', 'Set-Cookie': 'private' },
  });
  const send = vi.fn(async () => response);
  const init = { redirect: 'manual', headers: { Authorization: 'Bearer fixture' } } as const;
  const result = await guardedModelFetch(send)('http://localhost:11434', init);
  expect(send).toHaveBeenCalledExactlyOnceWith('http://localhost:11434', init);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(result.status).toBe(status);
  expect(result.ok).toBe(false);
  expect(result.body).toBeNull();
  expect([...result.headers]).toEqual([]);
});

it('checks code search and image runtime probes before transport', async () => {
  const { CodeExplorerTool } = await import('../../src/tools/code-explorer-tool.js');
  const { runLisaSelfieRefillPass } = await import('../../src/companion/lisa-selfie-refill.js');
  await new CodeExplorerTool({ endpoint: remote }).ask('question');
  await runLisaSelfieRefillPass({
    load1: () => 0, env: { CODEBUDDY_LISA_SELFIE_REFILL: 'true', COMFYUI_URL: remote },
    generate: vi.fn(),
  });
  expect(transport).not.toHaveBeenCalled();
});

it('isolates overlapping SDK calls from an unrelated task and restores the transport', async () => {
  const { withModelTransport } = await import('../../src/providers/sdk-transport.js');
  const run = () => withModelTransport(async () => {
    await Promise.resolve();
    return fetch(remote);
  });
  const a = run(), b = run();
  await fetch(remote, { method: 'HEAD' });
  await expect(a).rejects.toThrow(/local.only/i);
  await expect(b).rejects.toThrow(/local.only/i);
  expect(transport).toHaveBeenCalledExactlyOnceWith(remote, { method: 'HEAD' });
  expect(globalThis.fetch).toBe(transport);
});
