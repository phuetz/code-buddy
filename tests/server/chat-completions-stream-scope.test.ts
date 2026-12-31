import express from 'express';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';

const createServerAgent = vi.fn(async () => { throw new Error('the agent must not start'); });
vi.mock('../../src/server/agent-adapter.js', async () => ({
  ...(await vi.importActual<object>('../../src/server/agent-adapter.js')),
  createServerAgent,
}));

describe('POST /completions with stream: true', () => {
  it('requires the chat:stream scope like POST /', async () => {
    const { default: chatRoutes } = await import('../../src/server/routes/chat.js');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.auth = { scopes: ['chat'] } as never; next(); });
    app.use(chatRoutes);
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise((ready) => server.once('listening', ready));
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toContain('chat:stream');
      expect(createServerAgent).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});
