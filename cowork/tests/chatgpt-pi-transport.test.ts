import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AppConfig } from '../src/main/config/config-store';
import { dryRunPromptHook } from '../src/main/claude/claude-sdk-one-shot';
import { API_PROVIDER_PRESETS } from '../src/shared/api-model-presets';
import {
  applyPiModelRuntimeOverrides,
  buildPiModelLookupCandidates,
  buildSyntheticPiModel,
  inferPiApi,
  resolvePiModelString,
  resolvePiRouteProtocol,
} from '../src/main/claude/pi-model-resolution';

vi.mock('../src/main/config/config-store', () => ({ PROVIDER_PRESETS: {} }));
vi.mock('../src/main/claude/shared-auth', () => ({
  getSharedAuthStorage: () => ({ setRuntimeApiKey: vi.fn() }),
}));
vi.mock('../src/main/utils/logger', () => ({ log: vi.fn(), logWarn: vi.fn() }));

describe('ChatGPT pi transport (real pi-ai, local Codex server)', () => {
  let server: Server;
  let config: AppConfig;
  let failure: boolean;
  const preset = API_PROVIDER_PRESETS.chatgpt as { baseUrl: string };
  const officialAddress = preset.baseUrl;
  let requests: Array<{ path: string; account?: string; body: Record<string, unknown> }>;

  beforeEach(async () => {
    failure = false;
    requests = [];
    server = createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw) as Record<string, unknown>;
      requests.push({ path: req.url!, account: req.headers['chatgpt-account-id'] as string, body });
      if (req.url !== '/backend-api/codex/responses' || failure) {
        res.writeHead(failure ? 400 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'QA_CODEX_REFUSED: Responses required' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const item = {
        id: 'msg_qa', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Réponse Codex locale', annotations: [] }],
      };
      for (const event of [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [] } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Réponse Codex locale' },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response: { status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 3, total_tokens: 4 } } },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local listener');
    // Entirely synthetic JWT; no real profile or credentials are read.
    const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'qa-account' } })).toString('base64url');
    config = {
      provider: 'chatgpt', customProtocol: 'anthropic', model: 'gpt-5.5',
      apiKey: `e30.${claims}.qa`, baseUrl: `http://127.0.0.1:${address.port}/backend-api/codex`,
    } as AppConfig;
    // Subscription tokens only ever go to the official address: the local server plays that address here.
    preset.baseUrl = config.baseUrl!;
  });

  afterEach(async () => {
    preset.baseUrl = officialAddress;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('uses the Codex provider and Responses despite a stale customProtocol', () => {
    const protocol = resolvePiRouteProtocol('chatgpt', 'anthropic');
    expect(resolvePiModelString(config)).toBe('openai-codex/gpt-5.5');
    expect(inferPiApi(protocol)).toBe('openai-codex-responses');
    expect(buildPiModelLookupCandidates('gpt-5.5', { rawProvider: 'chatgpt', configProvider: protocol })[0])
      .toEqual({ provider: 'openai-codex', model: 'gpt-5.5' });
  });

  it('honors the configured Codex endpoint even for a registry model', () => {
    const model = buildSyntheticPiModel('gpt-5.5', 'openai', 'openai', 'https://unused.invalid/v1');
    expect(applyPiModelRuntimeOverrides(model, {
      rawProvider: 'chatgpt', customProtocol: 'anthropic', customBaseUrl: config.baseUrl,
    })).toMatchObject({ provider: 'openai-codex', api: 'openai-codex-responses', baseUrl: config.baseUrl });
  });

  it('sends the selected model and account header over Responses and reads its answer', async () => {
    const result = await dryRunPromptHook('Bonjour', config);
    expect(result.text).toBe('Réponse Codex locale');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      path: '/backend-api/codex/responses', account: 'qa-account',
      body: { model: 'gpt-5.5', stream: true, store: false, input: expect.any(Array) },
    });
    expect(requests[0]!.body).not.toHaveProperty('messages');
  });

  it('never sends the subscription token to an address other than the official one', async () => {
    preset.baseUrl = officialAddress;
    await expect(dryRunPromptHook('Bonjour', config)).rejects.toThrow('Unexpected subscription endpoint');
    expect(requests).toHaveLength(0);
  });

  it('rejects a pi-ai error result instead of returning empty successful text', async () => {
    failure = true;
    await expect(dryRunPromptHook('Bonjour', config)).rejects.toThrow('QA_CODEX_REFUSED');
  }, 12_000); // pi-ai retries HTTP failures after 1 + 2 + 4 seconds.
});
