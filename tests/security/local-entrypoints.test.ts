import { afterEach, expect, it, vi } from 'vitest';
import { checkRequestAddress, EndpointRefusedError } from '../../src/providers/model-egress.js';
import { configureProxy, getProxyUrl, shouldBypassProxy } from '../../src/utils/proxy-support.js';
import { HttpTransport, SSETransport, StreamableHttpTransport } from '../../src/mcp/transports.js';
import { WebScrapeTool } from '../../src/tools/web-scrape-tool.js';
import { CommunitySearchTool } from '../../src/tools/community-search.js';
import { UserHooksManager } from '../../src/hooks/user-hooks.js';
import { safeFetchFollow } from '../../src/security/safe-fetch.js';
import { assertSafeUrl } from '../../src/security/ssrf-guard.js';
import { ConfigResolver } from '../../src/config/config-resolver.js';
import { FetchTool } from '../../src/tools/fetch-tool.js';

vi.mock('../../src/security/ssrf-guard.js', () => ({ assertSafeUrl: vi.fn(async () => ({ safe: true })) }));
vi.mock('axios', () => ({ default: { create: () => ({ get: vi.fn() }) } }));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
const url = 'https://outside.invalid';

it('bypasses proxies on every loopback and installs none offline', () => {
  vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid');
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  configureProxy();
  expect(getProxyUrl()).toBeUndefined();
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  expect(shouldBypassProxy('127.255.0.2')).toBe(true);
});

it.each(['localhost', '127.0.0.2', '[::1]'])('rejects the relay on %s including custom ports', host => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'yes');
  vi.stubEnv('OMNIROUTE_BASE_URL', 'http://localhost:20200/v1');
  for (const port of [20128, 20200]) expect(() => checkRequestAddress(`http://${host}:${port}/v1/models`)).toThrow(EndpointRefusedError);
  expect(() => checkRequestAddress(`http://${host}:1234`)).not.toThrow();
});

it.each([HttpTransport, SSETransport, StreamableHttpTransport])('refuses remote MCP before the handshake (%s)', async Transport => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  await expect(new Transport({ type: 'http', url }).connect()).rejects.toThrow(EndpointRefusedError);
});

it('stops Scrapling before DNS or Python', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  const runScrapling = vi.fn();
  const result = await new WebScrapeTool({ runScrapling }).execute({ url });
  expect(result.success).toBe(false);
  expect(assertSafeUrl).not.toHaveBeenCalled();
  expect(runScrapling).not.toHaveBeenCalled();
});

it('stops community sources before DNS', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  await new CommunitySearchTool().search('sample');
  expect(assertSafeUrl).not.toHaveBeenCalled();
});

it('stops non-following requests before DNS', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  vi.stubGlobal('fetch', vi.fn());
  await new FetchTool().execute({ url, followRedirects: false });
  expect(assertSafeUrl).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('never follows HTTP hook redirects', async () => {
  const request = vi.fn(async () => new Response(null, { status: 307 }));
  vi.stubGlobal('fetch', request);
  const hooks = new UserHooksManager(process.cwd());
  await hooks['executeHttp']({ type: 'http', url }, {}, 'SessionStart');
  expect(request).toHaveBeenCalledWith(url, expect.objectContaining({ redirect: 'manual' }));
});

it('strips service keys only when crossing origins', async () => {
  const headers = { 'X-Api-Key': 'sample', 'X-Goog-Api-Key': 'sample', 'Xi-Api-Key': 'sample', 'X-Subscription-Token': 'sample' };
  const seen: Headers[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers));
    const location = ['/same', 'https://other.invalid/'][seen.length - 1];
    return location ? new Response(null, { status: 307, headers: { location } }) : new Response();
  });
  await safeFetchFollow(url, { headers });
  for (const key of Object.keys(headers)) {
    expect(seen[1]?.get(key)).toBe('sample');
    expect(seen[2]?.has(key)).toBe(false);
  }
});

it('does not move the environment key to a CLI override', () => {
  vi.stubEnv('GROK_API_KEY', 'sample');
  expect(new ConfigResolver().resolve({ baseURL: url }).apiKey).toBe('');
});

it('isolates inherited vision keys on per-server address changes', async () => {
  const { visionAccess, bindVisionEnvironment } = await import('../../cowork/src/main/mcp/vision-access.js');
  const parent = { OPENAI_API_KEY: 'test-primary', ANTHROPIC_AUTH_TOKEN: 'test-alternate' };
  const overrides = { OPENAI_BASE_URL: url, ANTHROPIC_BASE_URL: url };
  const env = { ...parent, ...overrides };
  bindVisionEnvironment(env, parent, overrides);
  for (const compatible of [true, false]) expect(() => visionAccess(compatible, url, env)).toThrow(EndpointRefusedError);
  const own = { ...overrides, OPENAI_API_KEY: 'test-override' };
  bindVisionEnvironment(own, parent, own);
  expect(visionAccess(true, url, own).apiKey).toBe('test-override');
  expect(() => visionAccess(false, url, own)).toThrow(EndpointRefusedError);
});

it('suppresses an existing telemetry opt-in only while local-only is active', async () => {
  const telemetry = await import('../../src/utils/telemetry-config.js');
  const atomic = await import('../../src/utils/atomic-write.js');
  vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
  vi.stubEnv('DO_NOT_TRACK', '');
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', '');
  telemetry.resetTelemetryCache();
  const read = vi.spyOn(atomic, 'readJsonAtomicSync').mockReturnValue({ telemetry: { enabled: true } });
  try {
    expect(telemetry.isTelemetryEnabled()).toBe(true);
    vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
    expect(telemetry.isTelemetryEnabled()).toBe(false);
  } finally {
    read.mockRestore();
    telemetry.resetTelemetryCache();
  }
});
