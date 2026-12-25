import '../helpers/config-home-first.js';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  intake: vi.fn(async () => ({ registered: ['telegram'], skipped: [], failed: [], noConfig: false })),
  a2a: vi.fn(() => ({ stop: vi.fn() })),
  connect: vi.fn(async () => {}),
  turns: vi.fn(async () => {}),
  shutdown: vi.fn(async () => {}),
}));
vi.mock('http', async () => {
  const actual = await vi.importActual<typeof import('node:http')>('node:http');
  return { ...actual, createServer: (...args: Parameters<typeof actual.createServer>) => {
    const server = actual.createServer(...args);
    server.listen = ((_port: number, _host: string, ready: () => unknown) => {
      queueMicrotask(() => { void ready(); });
      return server;
    }) as Server['listen'];
    server.address = () => ({ address: '127.0.0.1', family: 'IPv4', port: 32345 });
    server.close = ((ready: (error?: Error) => void) => { ready(); return server; }) as Server['close'];
    return server;
  } };
});
vi.mock('../../src/commands/handlers/channel-handlers.js', () => ({
  startConfiguredChannels: mocks.intake, stopInboundChannelTurns: mocks.turns,
  loadChannelConfig: () => ({ channels: [{ type: 'telegram', enabled: true }] }),
  instantiateChannel: async () => ({ connect: mocks.connect }),
}));
vi.mock('../../src/channels/index.js', async () => ({
  ...await vi.importActual('../../src/channels/index.js'),
  getChannelManager: () => ({ registerChannel: vi.fn(), shutdown: mocks.shutdown }),
}));
vi.mock('../../src/server/channel-a2a-bridge.js', () => ({ startChannelA2ABridge: mocks.a2a }));
vi.mock('../../src/server/heartbeat-monitor.js', () => ({ startApiHeartbeatMonitor: vi.fn(), stopApiHeartbeatMonitor: vi.fn() }));
vi.mock('../../src/fleet/autonomous-tick-broadcaster.js', () => ({ startAutonomousTick: vi.fn(), stopAutonomousTick: vi.fn() }));
vi.mock('../../src/fleet/heartbeat-broadcaster.js', () => ({ startFleetHeartbeat: vi.fn(), stopFleetHeartbeat: vi.fn() }));

const { startServer, stopServer } = await import('../../src/server/index.js');

afterEach(() => { vi.clearAllMocks(); vi.unstubAllEnvs(); });

describe('Grok server channel startup', () => {
  it.each([false, true])('autonomy selects the AI handler once with intake=%s', async (channelIntakeEnabled) => {
    vi.stubEnv('CODEBUDDY_INBOUND_AUTONOMY', 'true');
    vi.stubEnv('CODEBUDDY_SENSORY', 'false');
    const { server } = await startServer({ port: 0, host: '127.0.0.1', authEnabled: false, websocketEnabled: true, channelIntakeEnabled });
    try {
      expect(mocks.intake).toHaveBeenCalledOnce();
      expect(mocks.a2a).not.toHaveBeenCalled();
      expect(mocks.connect).not.toHaveBeenCalled();
    } finally { await stopServer(server); }
    expect(mocks.turns).toHaveBeenCalledOnce();
    expect(mocks.shutdown).toHaveBeenCalledOnce();
  });
});
