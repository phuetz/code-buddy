import { expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { startCatalogueServer } from './catalogue-routes-http-harness.js';

vi.mock('../../src/server/agent-adapter.js', async (original) => ({
  ...(await original<object>()),
  createServerAgent: async () => ({
    async *processUserMessageStream() {
      yield { type: 'content', content: 'first' };
      yield { type: 'content', content: 'second' };
      yield { type: 'done' };
    },
    getCurrentModel: () => 'm', dispose: () => undefined, abortCurrentOperation: () => undefined,
  }),
}));

it('streams to the local desktop without authentication even with a named owner', async () => {
  const ctx = await startCatalogueServer({ start: async (config) => {
    process.env.CODEBUDDY_OWNER_USER_ID = 'host';
    return (await import('../../src/server/index.js')).startServer({ ...config, authEnabled: false });
  } });
  const ws = new WebSocket(`${ctx.baseUrl.replace('http', 'ws')}/desktop`);
  try {
    const deltas: string[] = [];
    await new Promise<void>((done, fail) => {
      ws.once('error', fail);
      ws.once('open', () => ws.send(JSON.stringify({ type: 'session.start', payload: { prompt: 'hello' } })));
      ws.on('message', (data) => {
        const event = JSON.parse(String(data));
        if (event.type === 'stream.partial') deltas.push(event.payload.delta);
        if (event.type === 'stream.done') done();
        if (event.type === 'error') fail(new Error(String(data)));
      });
    });
    expect(deltas).toEqual(['first', 'second']);
  } finally {
    ws.close();
    await ctx.restore();
  }
}, 90_000);
