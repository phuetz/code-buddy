import http from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAICompatProvider } from '../../../src/codebuddy/providers/provider-openai-compat.js';
import type { CodeBuddyMessage } from '../../../src/codebuddy/client.js';
import { reduceStreamChunk } from '../../../src/agent/streaming/message-reducer.js';
import { getModelToolConfig } from '../../../src/config/model-tools.js';

const model = 'claude-haiku-5-5';
const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

async function endpoint(handle: (body: Record<string, unknown>, res: http.ServerResponse) => void) {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const part of req) body += String(part);
    handle(JSON.parse(body), res);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP port');
  return new OpenAICompatProvider({ apiKey: 'fixture-key', model,
    baseURL: `http://127.0.0.1:${address.port}/v1`, defaultMaxTokens: 100,
    getCircuitBreakerConfig: () => undefined });
}

function reply(body: Record<string, unknown>, res: http.ServerResponse) {
  const message = { role: 'assistant', content: 'pong' };
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'fixture', model, choices: [{ index: 0, delta: message, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  } else {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message, finish_reason: 'stop' }] }));
  }
}

describe('Anthropic compatible HTTP protocol', () => {
  it.each([false, true])('omits deprecated temperature (stream=%s)', async stream => {
    const client = await endpoint((body, res) => {
      if (Object.hasOwn(body, 'temperature')) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '`temperature` is deprecated for this model' } }));
      } else reply(body, res);
    });
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'ping' }];
    if (stream) {
      let text = '';
      for await (const chunk of client.chatStream(messages, [], { temperature: 0.2 })) {
        text += chunk.choices[0]?.delta.content ?? '';
      }
      expect(text).toBe('pong');
    } else {
      expect((await client.chat(messages, [], { temperature: 0.2 })).choices[0]?.message.content).toBe('pong');
    }
  });

  it.each([false, true])('preserves temperature for other models and follows opts.model (stream=%s)', async stream => {
    let seen: Record<string, unknown> = {};
    const client = await endpoint((body, res) => { seen = body; reply(body, res); });
    const opts = { model: 'fixture-with-temperature', temperature: 0.3 };
    if (stream) {
      for await (const _ of client.chatStream([{ role: 'user', content: 'ping' }], [], opts)) { /* drain */ }
    } else await client.chat([{ role: 'user', content: 'ping' }], [], opts);
    expect(seen.temperature).toBe(0.3);
    expect(seen.model).toBe(opts.model);
  });

  it('keeps repeated tool type atomic while assembling argument fragments for the next HTTP turn', async () => {
    let calls = 0;
    const client = await endpoint((body, res) => {
      calls++;
      if (calls === 1) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const fragments = [
          { index: 0, id: 'call-1', type: 'function', function: { name: 'view_file', arguments: '{"path":' } },
          { index: 0, type: 'function', function: { arguments: '"fixture.txt"}' } },
        ];
        res.end(fragments.map(tc => `data: ${JSON.stringify({ id: 'fixture', model,
          choices: [{ index: 0, delta: { tool_calls: [tc] }, finish_reason: null }] })}\n\n`).join('') + 'data: [DONE]\n\n');
        return;
      }
      const messages = body.messages as CodeBuddyMessage[];
      const type = messages.find(m => m.role === 'assistant')?.tool_calls?.[0]?.type;
      if (type !== 'function') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: "messages.1.assistant.tool_calls.0.type: Input should be 'function'" } }));
      } else reply(body, res);
    });
    const messages: CodeBuddyMessage[] = [{ role: 'user', content: 'Read fixture.txt' }];
    let accumulated: Record<string, unknown> = {};
    for await (const chunk of client.chatStream(messages, [])) accumulated = reduceStreamChunk(accumulated, chunk);
    const toolCalls = accumulated.tool_calls as NonNullable<CodeBuddyMessage['tool_calls']>;
    expect(JSON.parse(toolCalls[0]!.function.arguments)).toEqual({ path: 'fixture.txt' });
    const result = await client.chat([...messages, { role: 'assistant', content: '', tool_calls: toolCalls },
      { role: 'tool', tool_call_id: 'call-1', content: 'fixture' }], []);
    expect(result.choices[0]?.message.content).toBe('pong');
    expect(calls).toBe(2);
  });

  it('resolves the capability from the JSON table including vendor routing', () => {
    expect(getModelToolConfig(model)).toHaveProperty('acceptsTemperature', false);
    expect(getModelToolConfig(`anthropic/${model}`)).toHaveProperty('acceptsTemperature', false);
  });
});
