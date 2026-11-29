import { homedir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';

// Real client, provider, agent loop and accounting; only credentials and HTTP are fixtures.
vi.mock('../../src/providers/codex-oauth.js', async original => ({
  ...await original<typeof import('../../src/providers/codex-oauth.js')>(),
  hasCodexCredentials: () => true,
  getChatGptAuth: async () => ({ access_token: 'test-only', is_fedramp: false }),
}));
import { CodeBuddyAgent } from '../../src/agent/codebuddy-agent.js';
import { getCostTracker } from '../../src/utils/cost-tracker.js';
import { CHATGPT_OAUTH_SENTINEL } from '../../src/codebuddy/client.js';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it.each(['gpt-5', 'gpt-5.1', 'gpt-6-sol'])('keeps JSON session cost and turn cost at zero after subscription fallback from %s', async model => {
  getCostTracker().dispose();
  vi.stubEnv('CODEBUDDY_DISABLE_MCP', 'true');
  vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'false');
  const requests: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).endsWith('/responses')) return new Response(JSON.stringify({ models: [{ slug: 'gpt-6-sol', priority: 0 }] }));
    requests.push(JSON.parse(String(init?.body)).model);
    return new Response([
      { type: 'response.output_text.delta', delta: 'OK abonnement.' },
      { type: 'response.completed', response: { model: 'gpt-6-sol', usage: { input_tokens: 1200, output_tokens: 12 } } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  }));
  const agent = new CodeBuddyAgent(CHATGPT_OAUTH_SENTINEL, undefined, model, 1, false,
    undefined, homedir(), undefined, 'Réponds OK.');
  try {
    const chunks = [];
    for await (const chunk of agent.processUserMessageStream('Réponds uniquement OK.')) chunks.push(chunk);
    const cost = agent.getSessionCostExtended();
    expect(requests).toEqual(['gpt-6-sol']);
    expect(agent.getClient().getLastRequestedModel()).toBe(model);
    expect(agent.getClient().getLastEffectiveModel()).toBe('gpt-6-sol');
    expect(cost).toMatchObject({ total: 0, billing: 'subscription', pricing: 'subscription', estimated: false });
    expect(cost.inputTokens).toBe(1200);
    expect(cost.outputTokens).toBe(12);
    expect(agent.getSessionCost()).toBe(0);
    expect(chunks.some(chunk => chunk.content?.includes('cost: $0.00'))).toBe(true);
    expect(chunks.some(chunk => chunk.content?.includes('OK abonnement.'))).toBe(true);
    process.stdout.write(`${JSON.stringify({ requestedModel: model, model: agent.getClient().getLastEffectiveModel(), cost })}\n`);
  } finally { agent.dispose({ skipSessionLearning: true }); }
}, 60_000);
