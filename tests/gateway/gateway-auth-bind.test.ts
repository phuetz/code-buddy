/**
 * Audit flotte n° 4 — validateToken acceptait tout jeton, et l'écoute
 * suivait host (0.0.0.0) au lieu de bind=loopback.
 */
import http from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { secretsEqual } from '../../src/gateway/secret-compare.js';
import { GatewayServer } from '../../src/gateway/server.js';
import type { ClientState, GatewayMessage } from '../../src/gateway/types.js';
import { WebSocketGateway } from '../../src/gateway/ws-transport.js';

const TOKEN = 'jeton-attendu-de-test';

class ProbeGateway extends GatewayServer {
  seed(id: string): void {
    const client: ClientState = {
      id,
      authenticated: false,
      sessions: new Set(),
      connectedAt: 1,
      lastActivityAt: 1,
    };
    this.clients.set(id, client);
  }

  async authenticate(payload: Record<string, unknown>): Promise<GatewayMessage[]> {
    this.seed('c1');
    const sent: GatewayMessage[] = [];
    await this.onMessage(
      'c1',
      { type: 'auth', id: 'm1', payload, timestamp: 1 },
      (message) => { sent.push(message); },
    );
    return sent;
  }

  checkToken(token: string): Promise<boolean> {
    return this.validateToken(token);
  }
}

describe('gateway token auth', () => {
  it('rejects an unknown token when authentication is enabled', async () => {
    const gateway = new ProbeGateway({
      authEnabled: true,
      authMode: 'token',
      authToken: TOKEN,
    });

    expect(await gateway.checkToken('pas-un-secret')).toBe(false);
    const sent = await gateway.authenticate({ token: 'pas-un-secret' });
    expect(sent[0]?.type).toBe('error');
    expect(sent[0]?.payload).toMatchObject({ code: 'AUTH_FAILED' });
    expect(gateway['clients'].get('c1')?.authenticated).toBe(false);
  });

  it('accepts only the configured token', async () => {
    const gateway = new ProbeGateway({
      authEnabled: true,
      authMode: 'token',
      authToken: TOKEN,
    });

    expect(await gateway.checkToken(TOKEN)).toBe(true);
    const sent = await gateway.authenticate({ token: TOKEN, clientId: 'operateur' });
    expect(sent[0]?.type).toBe('auth_success');
    expect(gateway['clients'].get('c1')?.authenticated).toBe(true);
  });

  it('fails closed when auth is on and no token is configured', async () => {
    const gateway = new ProbeGateway({ authEnabled: true, authMode: 'token' });
    expect(await gateway.checkToken(TOKEN)).toBe(false);
    expect(await gateway.checkToken('')).toBe(false);
  });

  it('rejects a wrong password and accepts the configured one', async () => {
    const gateway = new ProbeGateway({
      authEnabled: true,
      authMode: 'password',
      authPassword: 'mot-de-passe-attendu',
    });

    const rejected = await gateway.authenticate({ password: 'mot-de-passe-atten' });
    expect(rejected[0]?.payload).toMatchObject({ code: 'AUTH_FAILED' });

    const accepted = await gateway.authenticate({ password: 'mot-de-passe-attendu' });
    expect(accepted[0]?.type).toBe('auth_success');
  });
});

describe('secretsEqual', () => {
  it('matches identical secrets and rejects a different length or value', () => {
    expect(secretsEqual('mot-de-passe-attendu', 'mot-de-passe-attendu')).toBe(true);
    expect(secretsEqual('mot-de-passe-attendu', 'mot-de-passe-atten')).toBe(false);
    expect(secretsEqual('mot-de-passe-attendu', 'mot-de-passe-attendu!')).toBe(false);
    expect(secretsEqual('aaaa', 'aaab')).toBe(false);
  });
});

describe('gateway bind address', () => {
  const gateways: WebSocketGateway[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (gateways.length > 0) {
      const gateway = gateways.pop();
      await gateway?.stop();
    }
  });

  function captureListenHost(): string[] {
    const hosts: string[] = [];
    const original = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (
      this: http.Server,
      ...args: unknown[]
    ) {
      const host = args[1];
      if (typeof host === 'string') hosts.push(host);
      return original.apply(this, args as Parameters<http.Server['listen']>);
    });
    return hosts;
  }

  it('listens on 127.0.0.1 by default when bind is loopback', async () => {
    const hosts = captureListenHost();
    const gateway = new WebSocketGateway({ port: 0, authEnabled: false });
    gateways.push(gateway);
    await gateway.start();
    expect(hosts).toContain('127.0.0.1');
    expect(gateway.getWebSocketStats().host).toBe('127.0.0.1');
    expect(gateway.getBindAddress()).toBe('127.0.0.1');
  });

  it('listens on 0.0.0.0 only when bind is all', async () => {
    const hosts = captureListenHost();
    const gateway = new WebSocketGateway({ port: 0, bind: 'all', authEnabled: false });
    gateways.push(gateway);
    await gateway.start();
    expect(hosts).toContain('0.0.0.0');
    expect(gateway.getWebSocketStats().host).toBe('0.0.0.0');
  });
});
