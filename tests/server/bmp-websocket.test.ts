import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { setupWebSocket, closeAllConnections } from '../../src/server/websocket/handler.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { createUserToken } from '../../src/server/auth/jwt.js';

const secret = 'bmp-websocket-secret-synthetic-only-32';
const legacy = 'legacy-websocket-synthetic-secret';
let server: Server | undefined;
let wss: WebSocketServer | undefined;
const sockets: WebSocket[] = [];
const base = { appId: 'buddy-mobile', version: '1.0' };
function token(extra = {}) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'codebuddy-bmp',
    aud: 'buddy-mobile',
    sub: 'alice',
    tenantId: 'a',
    deviceId: 'phone',
    jti: 'token-1',
    scopes: ['bmp:conversation'],
    iat: now - 10,
    exp: now + 600,
    ...extra,
  };
  const data = [{ alg: 'HS256', typ: 'JWT' }, claims]
    .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
    .join('.');
  return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
}
async function connect(enabled: boolean) {
  vi.stubEnv('CODEBUDDY_BMP', enabled ? 'true' : '');
  vi.stubEnv('CODEBUDDY_BMP_JWT_SECRET', secret);
  vi.stubEnv('JWT_SECRET', legacy);
  server = createServer();
  wss = await setupWebSocket(server, { ...DEFAULT_SERVER_CONFIG });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing address');
  const ws = new WebSocket(`ws://127.0.0.1:${address.port}/ws`);
  sockets.push(ws);
  const frames: Array<{
    type: string;
    payload: Record<string, unknown>;
    error?: { code: string };
    requestId?: string;
  }> = [];
  ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
  await once(ws, 'open');
  let seq = 0;
  async function send(type: string, payload: unknown) {
    const start = frames.length;
    ws.send(JSON.stringify({ type, id: `e-${++seq}`, requestId: `r-${seq}`, payload }));
    await vi.waitFor(() => expect(frames.length).toBeGreaterThan(start), {
      timeout: 10000,
      interval: 10,
    });
    return frames.at(-1)!;
  }
  return { ws, frames, send };
}
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  closeAllConnections();
  if (wss) await new Promise<void>((resolve) => wss!.close(() => resolve()));
  if (server?.listening) await new Promise<void>((resolve) => server!.close(() => resolve()));
  wss = undefined;
  server = undefined;
  vi.unstubAllEnvs();
});
describe('BMP transport on the existing /ws', () => {
  it('keeps the disabled legacy unknown-message and authentication contracts', async () => {
    const c = await connect(false);
    expect(
      (await c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: [] }))
        .error?.code
    ).toBe('UNKNOWN_TYPE');
    expect((await c.send('authenticate', { token: token() })).error?.code).toBe('AUTH_FAILED');
    expect(
      (await c.send('authenticate', { token: createUserToken('legacy-user', ['chat'], legacy) }))
        .type
    ).toBe('authenticated');
    expect((await c.send('ping', {})).type).toBe('pong');
  });
  it('requires a dedicated app token, negotiates version/capabilities and rejects legacy privilege escalation', async () => {
    const c = await connect(true);
    expect(
      (await c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: [] }))
        .payload.code
    ).toBe('APP_FORBIDDEN');
    await c.send('authenticate', { token: createUserToken('admin', ['admin'], legacy) });
    expect((await c.send('bmp.conversation.open', base)).payload.code).toBe('APP_FORBIDDEN');
    expect((await c.send('authenticate', { token: token() })).payload).toEqual({
      appId: 'buddy-mobile',
    });
    expect((await c.send('chat', { message: 'do not run' })).error?.code).toBe('FORBIDDEN');
    expect((await c.send('execute_tool', { name: 'bash' })).error?.code).toBe('FORBIDDEN');
    expect(
      (await c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['2.0'], extensions: [] }))
        .payload.code
    ).toBe('UNSUPPORTED_VERSION');
    expect(
      (await c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: [] })).type
    ).toBe('bmp.ready');
    expect(
      (
        await c.send('bmp.capabilities.set', {
          ...base,
          catalogVersion: '1.0',
          capabilities: ['text.stream'],
        })
      ).payload.capabilities
    ).toEqual(['text.stream']);
    const opened = await c.send('bmp.conversation.open', base);
    expect(opened.type).toBe('bmp.conversation.opened');
    expect((await c.send('bmp.future', base)).payload.code).toBe('UNKNOWN_TYPE');
    expect((await c.send('bmp.conversation.open', { ...base, role: 'admin' })).payload.code).toBe(
      'INVALID_PAYLOAD'
    );
    // Reauthentication must discard BMP negotiation and authority.
    await c.send('authenticate', { token: createUserToken('legacy-user', ['chat'], legacy) });
    expect((await c.send('bmp.conversation.open', base)).payload.code).toBe('APP_FORBIDDEN');
  });
  it('refuses app-mismatched, expired and revoked credentials on the real transport', async () => {
    const c = await connect(true);
    for (const extra of [{ aud: 'mysoulmate' }, { exp: 1 }])
      expect((await c.send('authenticate', { token: token(extra) })).error?.code).toBe(
        'AUTH_FAILED'
      );
    await c.send('authenticate', { token: token() });
    vi.stubEnv('CODEBUDDY_BMP_REVOKED_JTIS', 'token-1');
    expect(
      (await c.send('bmp.hello', { appId: 'buddy-mobile', versions: ['1.0'], extensions: [] }))
        .payload.code
    ).toBe('AUTH_EXPIRED');
  });
});
