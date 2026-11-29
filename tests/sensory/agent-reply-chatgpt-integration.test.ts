import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { removeTestDir } from '../helpers/tmp.js';

// Only credentials and network transport are simulated. The voice wrapper,
// CodeBuddyAgent, Responses provider and file tool execute their real code.
vi.mock('../../src/providers/codex-oauth.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/providers/codex-oauth.js')>(),
  hasCodexCredentials: () => true,
  getChatGptAuth: async () => ({ access_token: 'mock-oauth', is_fedramp: false }),
}));
vi.mock('../../src/sensory/voice-loop.js', () => ({
  resolveVoiceModel: async () => ({
    model: 'local-fallback', apiKey: 'ollama', baseURL: 'http://127.0.0.1:11434/v1',
  }),
}));

import { makeAgentReply } from '../../src/sensory/agent-reply.js';

it('reads a real file through the real voice agent on the pinned ChatGPT route', async () => {
  const cwd = mkdtempSync(join(homedir(), 'voice-route-'));
  const file = join(cwd, 'preuve.txt');
  writeFileSync(file, 'TEMOIN-ROUTE-CHATGPT-0611');
  const requests: Array<{ url: string; model?: string; input?: unknown }> = [];
  const events = (...items: unknown[]) => new Response(
    items.map(item => `data: ${JSON.stringify(item)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
  vi.stubEnv('CODEBUDDY_PROVIDER', 'chatgpt-oauth');
  vi.stubEnv('CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL', 'gpt-5.6-luna');
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.endsWith('/responses')) return new Response('{}', { status: 404 });
    const body = JSON.parse(String(init?.body)) as { model?: string; input?: unknown };
    requests.push({ url, model: body.model, input: body.input });
    if (requests.length === 1) {
      return events({ type: 'response.output_item.done', item: {
        type: 'function_call', call_id: 'read-proof', name: 'view_file',
        arguments: JSON.stringify({ path: file }),
      } }, { type: 'response.completed' });
    }
    return events({ type: 'response.output_text.delta', delta: 'Le fichier contient TEMOIN-ROUTE-CHATGPT-0611.' },
      { type: 'response.completed' });
  }));
  const reply = makeAgentReply({ cwd, permissionMode: 'plan', summarize: async output => output });
  try {
    const answer = await reply('Lis preuve.txt et indique son contenu.');
    expect(answer).toContain('TEMOIN-ROUTE-CHATGPT-0611');
    expect(requests).toHaveLength(2);
    expect(requests.every(request => request.url === 'https://chatgpt.com/backend-api/codex/responses'
      && request.model === 'gpt-5.6-luna')).toBe(true);
    expect(JSON.stringify(requests[1]?.input)).toContain('TEMOIN-ROUTE-CHATGPT-0611');
    expect(JSON.stringify(requests[1]?.input)).toContain('function_call_output');
    const toolResult = (requests[1]?.input as Array<{ type: string; output?: string }>)
      .find(item => item.type === 'function_call_output')?.output;
    const trace = `${JSON.stringify({
      prompt: 'Lis preuve.txt et indique son contenu.',
      routes: requests.map(({ url, model }) => ({ url, model })),
      tool: 'view_file', arguments: { path: 'preuve.txt' },
      result: toolResult?.replaceAll(cwd, '<QA_CWD>'), answer,
    })}\n`;
    process.stdout.write(trace);
    if (process.env.CODEBUDDY_QA_TRACE_FILE) writeFileSync(process.env.CODEBUDDY_QA_TRACE_FILE, trace);
  } finally {
    reply.dispose();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    removeTestDir(cwd);
  }
}, 60_000);
