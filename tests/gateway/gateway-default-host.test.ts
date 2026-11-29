import { describe, expect, it } from 'vitest';
import { DEFAULT_GATEWAY_CONFIG } from '../../src/gateway/types.js';
import { WebSocketGateway } from '../../src/gateway/ws-transport.js';

describe('gateway default host before listening', () => {
  it('keeps the default configuration and transport on loopback', () => {
    expect(DEFAULT_GATEWAY_CONFIG.host).toBe('127.0.0.1');
    const gateway = new WebSocketGateway();
    expect(gateway.getBindAddress()).toBe('127.0.0.1');
    expect(gateway.getWebSocketStats().host).toBe('127.0.0.1');
  });
});
