import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { waitForOauthListenerClosed } from './codex-oauth-loopback.js';

const connect = vi.hoisted(() => vi.fn());
vi.mock('node:net', () => ({ createConnection: connect }));

it('requires a refusal after a reset during listener shutdown', async () => {
  const errors = ['ECONNRESET', 'ECONNREFUSED'];
  connect.mockImplementation(() => {
    const socket = Object.assign(new EventEmitter(), { setTimeout: vi.fn(), destroy: vi.fn() });
    queueMicrotask(() => socket.emit('error', Object.assign(new Error('probe'), { code: errors.shift() })));
    return socket;
  });
  await waitForOauthListenerClosed(1, 'localhost');
  expect(connect).toHaveBeenCalledTimes(2);
});
