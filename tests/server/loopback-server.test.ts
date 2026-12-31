import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/utils/logger.js';

type Started = Awaited<ReturnType<typeof import('../../src/server/index.js')['startServer']>>;
let started: Started | undefined;
let occupied: Server | undefined;
const key = randomBytes(32).toString('hex');

function nonLoopbackHost(): string {
  const host = process.env.CODEBUDDY_TEST_BIND_HOST ?? Object.values(os.networkInterfaces())
    .flat().find((entry) => entry?.family === 'IPv4' && !entry.internal)?.address;
  if (!host) throw new Error('This socket test requires a local non-loopback IPv4 address');
  return host;
}

async function listen(server: Server, host: string, port: number): Promise<void> {
  const ready = once(server, 'listening');
  server.listen(port, host);
  await ready;
}

async function unusedPort(host: string): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = randomInt(5701, 65536);
    const probe = createServer();
    try {
      await listen(probe, host, port);
      await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
      return port;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('No free test port above 5700');
}

async function boot(host: string, port: number): Promise<Started> {
  const { startServer } = await import('../../src/server/index.js');
  started = await startServer({ host, port, authEnabled: true, jwtSecret: randomBytes(32).toString('hex'),
    websocketEnabled: false, channelIntakeEnabled: false, logging: false, rateLimit: false, cors: false });
  return started;
}

function call(host: string, port: number, route = '/api/health/live', body?: string,
  headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: host, localAddress: host, port, path: route,
      method: body === undefined ? 'GET' : 'POST', agent: false,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.setTimeout(3000, () => req.destroy(new Error('Test HTTP timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

beforeEach(async () => {
  vi.stubEnv('CODEBUDDY_SERVER_LOOPBACK_ALSO', 'true');
  vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS', 'true');
  vi.stubEnv('CODEBUDDY_TRUSTED_PROXIES', '');
  for (const name of ['CODEBUDDY_HTTPS', 'CODEBUDDY_MOBILE_TLS', 'CODEBUDDY_SENSORY',
    'CODEBUDDY_INBOUND_AUTONOMY', 'CODEBUDDY_DASHBOARD_LOGIN']) vi.stubEnv(name, 'false');
  const root = path.join(os.homedir(), 'loopback-server-fixture');
  await mkdir(root, { recursive: true });
  await writeFile(path.join(root, 'hmac'), key, { mode: 0o600 });
  vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS_SECRET_FILE', path.join(root, 'hmac'));
  vi.stubEnv('CODEBUDDY_ALEXA_QUESTIONS_PATH', path.join(root, 'questions.json'));
});

afterEach(async () => {
  try {
    if (started) {
      const { stopServer } = await import('../../src/server/index.js');
      await stopServer(started.server);
    }
  } finally {
    started = undefined;
    if (occupied?.listening) await new Promise<void>((resolve, reject) =>
      occupied!.close(error => error ? reject(error) : resolve()));
    occupied = undefined;
    const { closeSharedQuestionHub } = await import('../../src/server/questions/runtime.js');
    await closeSharedQuestionHub();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

describe('real server loopback opt-in (actual sockets, isolated HOME)', () => {
  it('off: serves only the configured non-loopback address', async () => {
    vi.stubEnv('CODEBUDDY_SERVER_LOOPBACK_ALSO', undefined);
    const host = nonLoopbackHost();
    const port = await unusedPort(host);
    await boot(host, port);
    expect((await call(host, port)).status).toBe(200);
    await expect(call('127.0.0.1', port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
  });

  it('on: serves both addresses, preserves JWT and closes both sockets', async () => {
    const host = nonLoopbackHost();
    const port = await unusedPort(host);
    const result = await boot(host, port);
    expect(result.app.get('trust proxy')).toBe(false);
    for (const address of [host, '127.0.0.1']) {
      expect((await call(address, port)).status).toBe(200);
      expect((await call(address, port, '/api/sessions')).status).toBe(401);
    }
    const { stopServer } = await import('../../src/server/index.js');
    await stopServer(result.server);
    started = undefined;
    for (const address of [host, '127.0.0.1']) {
      await expect(call(address, port)).rejects.toMatchObject({ code: 'ECONNREFUSED' });
    }
  });

  it('on with loopback: keeps a single listener without a conflict warning', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const port = await unusedPort('127.0.0.1');
    await boot('127.0.0.1', port);
    expect((await call('127.0.0.1', port)).status).toBe(200);
    expect(warn.mock.calls.some(([message]) => String(message).startsWith('[server-loopback]'))).toBe(false);
  });

  it.each(['0.0.0.0', '::'])('refuses the additional listener for wildcard %s', async (host) => {
    const warn = vi.spyOn(logger, 'warn');
    const port = await unusedPort(host);
    await boot(host, port);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[server-loopback] Additional listener refused'));
    expect((await call('127.0.0.1', port)).status).toBe(200); // primary wildcard already covers loopback
  });

  it('a taken loopback port leaves the primary API available', async () => {
    const host = nonLoopbackHost();
    const port = await unusedPort(host);
    occupied = createServer((_req, res) => res.end('other test listener'));
    await listen(occupied, '127.0.0.1', port);
    const warn = vi.spyOn(logger, 'warn');
    await boot(host, port);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('primary remains available'),
      expect.objectContaining({ code: 'EADDRINUSE' }));
    expect((await call(host, port)).status).toBe(200);
    expect((await call('127.0.0.1', port)).body).toBe('other test listener');
  });

  it('real Alexa route: signed bytes yield 200 then 409 locally; network yields 403 even with spoofed XFF', async () => {
    const host = nonLoopbackHost();
    const port = await unusedPort(host);
    await boot(host, port);
    const { getSharedQuestionHub } = await import('../../src/server/questions/runtime.js');
    const question = await getSharedQuestionHub().publish({ texte: 'Confirmer le témoin ?', classe: 'confirmation',
      choix: [{ id: 'yes', texte: 'Oui' }, { id: 'no', texte: 'Non' }], expiresAt: Date.now() + 30_000 });
    const body = JSON.stringify({ question: question.id, choix: 'yes', mode: 'toucher' });
    const stamp = String(Math.floor(Date.now() / 1000));
    const headers = { 'X-Lisa-Horodatage': stamp,
      'X-Lisa-Signature': createHmac('sha256', key).update(stamp).update('.').update(body).digest('hex') };
    const route = '/api/alexa/questions/reponse';
    const forwardingCases: Record<string, string>[] = [{}, { 'X-Forwarded-For': '127.0.0.1' }];
    for (const forwarding of forwardingCases) {
      const denied = await call(host, port, route, body, { ...headers, ...forwarding });
      expect(denied.status).toBe(403);
      expect(JSON.parse(denied.body)).toEqual({ status: 'local_only' });
    }
    const unsigned = await call('127.0.0.1', port, route, body);
    expect(unsigned.status).toBe(401);
    const accepted = await call('127.0.0.1', port, route, body, headers);
    expect(accepted.status).toBe(200);
    expect(JSON.parse(accepted.body)).toEqual({ status: 'accepted' });
    const duplicate = await call('127.0.0.1', port, route, body, headers);
    expect(duplicate.status).toBe(409);
    expect(JSON.parse(duplicate.body)).toEqual({ status: 'already_answered' });
  });
});
