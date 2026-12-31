/**
 * Minimal scripted OpenAI-compatible chat server on 127.0.0.1 for driving the
 * real `buddy` binary deterministically (no network, no model).
 *
 * The script receives each `/v1/chat/completions` request body and returns a
 * reply: plain text, or tool calls. Streaming (`stream: true`) replies are
 * sent as SSE chunks the way OpenAI does, text split into several deltas.
 */

import * as http from 'http';
import type { AddressInfo } from 'net';

export interface FakeChatRequest {
  model?: string;
  stream?: boolean;
  messages: Array<{ role: string; content?: unknown; tool_calls?: unknown; tool_call_id?: string }>;
  tools?: Array<{
    type: string;
    function: { name: string; parameters?: { properties?: Record<string, unknown> } };
  }>;
}

export type FakeChatReply = (
  | { text: string }
  | { toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> }
) & {
  /** Wait this long before answering (lets a test cancel a turn in flight). */
  delayMs?: number;
};

export interface FakeOpenAIServer {
  baseURL: string;
  requests: FakeChatRequest[];
  close(): Promise<void>;
}

function sse(res: http.ServerResponse, payload: unknown): void {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

export async function startFakeOpenAIServer(
  script: (request: FakeChatRequest, index: number) => FakeChatReply
): Promise<FakeOpenAIServer> {
  const requests: FakeChatRequest[] = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      const url = req.url ?? '';
      if (req.method === 'POST' && url.endsWith('/chat/completions')) {
        let request: FakeChatRequest;
        try {
          request = JSON.parse(body) as FakeChatRequest;
        } catch {
          res.writeHead(400).end();
          return;
        }
        requests.push(request);
        const reply = script(request, requests.length - 1);
        if (reply.delayMs) {
          const timer = setTimeout(() => respond(request, reply), reply.delayMs);
          res.on('close', () => clearTimeout(timer));
          return;
        }
        respond(request, reply);
        return;
      }
      if (req.method === 'GET' && url.endsWith('/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'fake-model', object: 'model' }] }));
        return;
      }
      res.writeHead(404).end();

      function respond(request: FakeChatRequest, reply: FakeChatReply): void {
        if (res.writableEnded || res.destroyed) return;
        const id = `chatcmpl-fake-${requests.length}`;
        const base = {
          id,
          object: 'chat.completion.chunk',
          created: 0,
          model: request.model ?? 'fake-model',
        };

        if (request.stream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          if ('text' in reply) {
            const words = reply.text.split(/(?<= )/);
            sse(res, {
              ...base,
              choices: [
                { index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null },
              ],
            });
            for (const word of words) {
              sse(res, {
                ...base,
                choices: [{ index: 0, delta: { content: word }, finish_reason: null }],
              });
            }
            sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
          } else {
            sse(res, {
              ...base,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: reply.toolCalls.map((call, index) => ({
                      index,
                      id: call.id,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                    })),
                  },
                  finish_reason: null,
                },
              ],
            });
            sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
          }
          sse(res, {
            ...base,
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          });
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }

        const message =
          'text' in reply
            ? { role: 'assistant', content: reply.text }
            : {
                role: 'assistant',
                content: null,
                tool_calls: reply.toolCalls.map((call) => ({
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id,
            object: 'chat.completion',
            created: 0,
            model: request.model ?? 'fake-model',
            choices: [
              { index: 0, message, finish_reason: 'text' in reply ? 'stop' : 'tool_calls' },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })
        );
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** True when the last message of the request is a tool result (a follow-up round). */
export function isToolFollowUp(request: FakeChatRequest): boolean {
  return request.messages[request.messages.length - 1]?.role === 'tool';
}

/** The user text of the request (last user message), for routing scripts. */
export function lastUserText(request: FakeChatRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const message = request.messages[i]!;
    if (message.role === 'user') {
      return typeof message.content === 'string'
        ? message.content
        : JSON.stringify(message.content);
    }
  }
  return '';
}
