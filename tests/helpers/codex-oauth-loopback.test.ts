import * as net from 'node:net';
import { describe, expect, it } from 'vitest';
import { waitForOauthListenerClosed } from './codex-oauth-loopback.js';

async function listen(): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer((socket) => { socket.end(); });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  return { server, port: (server.address() as net.AddressInfo).port };
}

describe('OAuth listener closure polling', () => {
  it('waits for a listener that closes on a later turn', async () => {
    const { server, port } = await listen();
    const timer = setTimeout(() => { server.close(); }, 80);
    try {
      await waitForOauthListenerClosed(port, '127.0.0.1');
      expect(server.listening).toBe(false);
    } finally {
      clearTimeout(timer);
      if (server.listening) await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });

  it('fails within a bounded wait when the listener stays open', async () => {
    const { server, port } = await listen();
    try {
      await expect(waitForOauthListenerClosed(port, '127.0.0.1', 60))
        .rejects.toThrow('still accepts connections after 60 ms');
      expect(server.listening).toBe(true);
    } finally {
      await new Promise<void>((resolve) => { server.close(() => resolve()); });
    }
  });
});
