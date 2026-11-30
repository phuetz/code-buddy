/** Preload only for offline CLI QA. Reject every unplanned network access. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
process.env.CODEBUDDY_OPENAI_STABLE_CONTEXT = 'true';
if (process.env.CACHE_QA_SCENARIO === 'mcp') {
  const { getMCPManager } = await import('../src/codebuddy/tools.js');
  const { mcpFixture } = await import('../tests/fixtures/cache-context/mcp-tools.js');
  const manager = getMCPManager();
  manager.getTools = () => mcpFixture(3);
  manager.getServers = () => ['fixture-0', 'fixture-1', 'fixture-2'];
}
let request = 0;
globalThis.fetch = async (input, init) => {
  const url = String(input);
  if (process.env.CACHE_QA_SCENARIO !== 'loop' || url !== 'https://offline.invalid/v1/chat/completions') {
    throw new Error(`Offline QA: network denied (${new URL(url).hostname})`);
  }
  request++;
  if (request > 5) throw new Error('Offline QA: maximum five simulated requests');
  const raw = String(init?.body ?? '');
  const response = { id: `offline-${request}`, object: 'chat.completion.chunk', model: 'gpt-4o', choices: [{ index: 0,
    delta: { role: 'assistant', tool_calls: [{ index: 0, id: `read-${request}`, type: 'function',
      function: { name: 'view_file', arguments: '{"path":"QA_MISSING_FILE_CACHE_CONTEXT.ts"}' } }] }, finish_reason: 'tool_calls' }] };
  const dir = process.env.CACHE_QA_ARTIFACTS;
  if (dir) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `cli-request-${request}.json`), raw);
    writeFileSync(join(dir, `cli-response-${request}.json`), JSON.stringify(response, null, 2));
  }
  return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
};
