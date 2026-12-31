import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { runAgentCompletion, streamAgentDeltas, type ServerAgent } from '../../src/server/agent-adapter.js';

it.each([false, true])('rejects a silent ordinary model switch before execution (stream=%s)', async stream => {
  const run = vi.fn();
  const agent = {
    getCurrentModel: () => 'original', getChatHistory: () => [], setModel: async () => {},
    async processUserMessage() { run(); return []; },
    async *processUserMessageStream() { run(); yield { type: 'content', content: 'ok' }; },
  } as unknown as ServerAgent;
  async function request() {
    if (!stream) return runAgentCompletion(agent, 'hello', { model: 'ignored' });
    for await (const chunk of streamAgentDeltas(agent, 'hello', { model: 'ignored' })) void chunk;
  }
  await expect(request()).rejects.toThrow('Requested model was not selected');
  expect(run).not.toHaveBeenCalled();
});

it('holds execute_tool on the same socket until the default is restored', async () => {
  const { setupWebSocket } = await import('../../src/server/websocket/handler.js');
  const { connections } = await import('../../src/server/websocket/connection-stats.js');
  const server = await setupWebSocket(createServer(), { authEnabled: false } as never);
  const responses: string[] = [];
  const ws = Object.assign(new EventEmitter(), { readyState: 1, OPEN: 1, send: (text: string) => responses.push(text) });
  let current = 'original';
  let offline = true;
  const tool = vi.fn(async () => ({ success: true, output: current }));
  const agent = {
    getCurrentModel: () => current, getChatHistory: () => [],
    async setModel(id: string) {
      if (offline && id === 'original') throw new Error('default offline');
      current = id;
    },
    async processUserMessage() { return []; }, executeToolByName: tool,
  } as unknown as ServerAgent;
  try {
    server.emit('connection', ws as never, { socket: { remoteAddress: '127.0.0.1' }, headers: {} } as never);
    const state = connections.get(ws as never)!;
    state.scopes.push('tools:execute');
    state.agent = agent;
    await expect(runAgentCompletion(agent, 'hello', { model: 'temporary' })).rejects.toThrow('default offline');
    const send = async () => {
      const frame = JSON.stringify({ type: 'execute_tool', payload: { name: 'list_directory' } });
      await ws.listeners('message')[0]!(Buffer.from(frame));
      return responses.at(-1);
    };
    expect(await send()).toContain('default offline');
    expect(tool).not.toHaveBeenCalled();
    offline = false;
    expect(await send()).toContain('original');
    expect(tool).toHaveBeenCalledTimes(1);
  } finally { ws.emit('close'); server.close(); }
}, 30000);
