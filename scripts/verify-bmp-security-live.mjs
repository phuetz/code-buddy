#!/usr/bin/env node
// Real CLI security smoke test. All credentials are ephemeral and omitted from traces.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const qa = resolve(process.env.BMP_SECURITY_QA ?? '_qa/bmp-security-live');
mkdirSync(qa, { recursive: true, mode: 0o700 });
for (const name of ['weak-server.log', 'strong-server.log', 'results.json']) {
  if (existsSync(join(qa, name)))
    throw new Error('Choose a fresh BMP_SECURITY_QA directory; existing evidence is preserved');
}
const home = join(qa, 'home');
mkdirSync(home, { recursive: true, mode: 0o700 });
mkdirSync(join(qa, 'tmp'), { recursive: true, mode: 0o700 });
const trace = [];
function record(label, details) {
  const row = { label, ...details };
  trace.push(row);
  process.stdout.write(JSON.stringify(row) + '\n');
}
const common = {
  PATH: process.env.PATH,
  HOME: home,
  TMPDIR: join(qa, 'tmp'),
  NODE_ENV: 'development',
  NO_COLOR: '1',
  DO_NOT_TRACK: '1',
  CODEBUDDY_PROVIDER: 'ollama',
  OLLAMA_HOST: 'http://127.0.0.1:11434',
};
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
async function wait(predicate) {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for protocol result');
}
async function runServer(label, secret, scenario) {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise((resolveClose) => reservation.close(resolveClose));
  const bmpKey = randomBytes(32).toString('hex');
  const log = createWriteStream(join(qa, `${label}-server.log`), { flags: 'wx', mode: 0o600 });
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/index.ts', 'server', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: process.cwd(),
      env: {
        ...common,
        JWT_SECRET: secret,
        CODEBUDDY_BMP: 'true',
        CODEBUDDY_BMP_JWT_SECRET: bmpKey,
        CODEBUDDY_BMP_REVOKED_JTIS: 'aaa, bbb, ,',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  const exited = once(child, 'exit');
  const sockets = [];
  const base = `http://127.0.0.1:${port}`;
  const post = async (route, body, headers = {}) =>
    fetch(`${base}/api/auth/device/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  async function connect() {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    sockets.push(ws);
    const frames = [];
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
    await new Promise((resolveOpen, reject) => {
      ws.once('open', resolveOpen);
      ws.once('error', reject);
    });
    await wait(() => frames.some((frame) => frame.type === 'connected'));
    return { ws, frames, send: (type, payload) => ws.send(JSON.stringify({ type, payload })) };
  }
  function token(jti) {
    const now = Math.floor(Date.now() / 1000);
    const content = [
      { alg: 'HS256', typ: 'JWT' },
      {
        iss: 'codebuddy-bmp',
        aud: 'buddy-mobile',
        sub: 'synthetic',
        tenantId: 'qa',
        deviceId: 'qa',
        jti,
        scopes: ['bmp:conversation'],
        iat: now,
        exp: now + 600,
      },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString('base64url'))
      .join('.');
    return content + '.' + createHmac('sha256', bmpKey).update(content).digest('base64url');
  }
  try {
    let ready = false;
    for (let i = 0; i < 600; i++) {
      if (child.exitCode !== null) throw new Error('CLI exited before ready');
      try {
        if ((await fetch(`${base}/api/health`)).ok) {
          ready = true;
          break;
        }
      } catch {
        /* booting */
      }
      await delay(100);
    }
    assert(ready, 'CLI health timeout');
    await scenario({ post, connect, token, port });
  } finally {
    for (const ws of sockets) ws.terminate();
    if (child.exitCode === null) {
      process.kill(-child.pid, 'SIGTERM');
      const stopped = await Promise.race([exited, delay(10000).then(() => null)]);
      if (!stopped) {
        process.kill(-child.pid, 'SIGKILL');
        await exited;
      }
    }
    log.end();
    let closed = false;
    try {
      await fetch(`${base}/api/health`);
    } catch {
      closed = true;
    }
    assert(closed, 'Server still reachable after shutdown');
    record('server stopped', { phase: label, portClosed: closed });
  }
}

try {
  for (const strong of [false, true]) {
    await runServer(
      strong ? 'strong' : 'weak',
      strong ? randomBytes(16).toString('hex') : 'x',
      async ({ post, connect, token, port }) => {
        const pairing = spawnSync(
          process.execPath,
          ['--import', 'tsx', 'src/index.ts', 'pair', '--json'],
          { cwd: process.cwd(), env: common, encoding: 'utf8', timeout: 60000 }
        );
        assert.equal(pairing.status, 0, 'Local CLI pair failed');
        const { pairingCode } = JSON.parse(pairing.stdout);
        const keys = await webcrypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign', 'verify']
        );
        const registration = await post('register', {
          pairingCode,
          deviceName: 'QA synthetic',
          publicKeyJwk: await webcrypto.subtle.exportKey('jwk', keys.publicKey),
        });
        assert.equal(registration.status, 200);
        const { deviceId } = await registration.json();
        const challenge = await post('challenge', { deviceId });
        assert.equal(challenge.status, 200);
        const { nonce } = await challenge.json();
        const signature = Buffer.from(
          await webcrypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' },
            keys.privateKey,
            Buffer.from(`${deviceId}.${nonce}`)
          )
        ).toString('base64url');
        const verification = await post('verify', { deviceId, nonce, signature });
        assert.equal(verification.status, strong ? 200 : 503);
        record('device issuance', {
          secretCharacters: strong ? 32 : 1,
          status: verification.status,
        });
        const proxied = await post(
          'register',
          {},
          { 'X-Forwarded-For': '203.0.113.50', 'X-Forwarded-Proto': 'https' }
        );
        assert.equal(proxied.status, 403);
        record('untrusted proxy cannot bypass HTTPS', { status: proxied.status });
        if (!strong) return;
        const revoked = await connect();
        revoked.send('authenticate', { token: token('bbb') });
        await wait(() => revoked.frames.some((frame) => frame.type === 'error'));
        assert(!revoked.frames.some((frame) => frame.type === 'authenticated'));
        record('whitespace revocation', { authenticated: false });
        revoked.ws.close();
        await once(revoked.ws, 'close');
        const client = await connect();
        for (const type of ['ping', 'stop', 'session.detach']) client.send(type);
        await wait(
          () => client.frames.filter((frame) => frame.error?.code === 'UNAUTHORIZED').length === 3
        );
        record('authentication required', { types: ['ping', 'stop', 'session.detach'], denied: 3 });
        client.send('authenticate', { token: token('active') });
        await wait(() => client.frames.some((frame) => frame.type === 'authenticated'));
        for (let index = 0; index < 80; index++) client.send('ping');
        await wait(
          () =>
            client.frames.filter(
              (frame) => frame.type === 'pong' || frame.error?.code === 'RATE_LIMITED'
            ).length === 80
        );
        const pong = client.frames.filter((frame) => frame.type === 'pong').length;
        const limited = client.frames.filter(
          (frame) => frame.error?.code === 'RATE_LIMITED'
        ).length;
        assert.equal(pong, 60);
        assert.equal(limited, 20);
        record('ping limit', { sent: 80, pong, limited });
        // One authenticated socket plus 99 anonymous sockets fill the default cap.
        for (let index = 0; index < 99; index++) await connect();
        const extra = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        extra.on('error', () => {});
        const status = await new Promise((resolveStatus, reject) => {
          extra.once('unexpected-response', (_request, response) => {
            response.resume();
            extra.terminate();
            resolveStatus(response.statusCode);
          });
          extra.once('open', () => {
            extra.close();
            reject(new Error('101st connection accepted'));
          });
        });
        assert.equal(status, 503);
        record('connection cap', { accepted: 100, nextHttpStatus: status });
      }
    );
  }
  record('PASS', {});
} finally {
  writeFileSync(join(qa, 'results.json'), JSON.stringify(trace, null, 2) + '\n', {
    flag: 'wx',
    mode: 0o600,
  });
}
