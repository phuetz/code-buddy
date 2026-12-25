import { fork } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { createHmac, randomBytes, webcrypto } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, expect, it, vi } from 'vitest';
import {
  authenticateBmpToken,
  bmpIdentityActive,
  type BmpIdentity,
} from '../../src/server/bmp/auth.js';
import { BmpStore } from '../../src/server/bmp/store.js';
import { bmpPhotoManifest, BMP_TUS_PROFILE } from '../../src/server/bmp/tus-skeleton.js';
import { DeviceAuthStore } from '../../src/server/auth/device-store.js';
import { createDeviceAuthRoutes } from '../../src/server/routes/device-auth.js';
import { createJsonLoggingMiddleware } from '../../src/server/middleware/logging.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/server/types.js';
import { logger } from '../../src/utils/logger.js';

const roots: string[] = [];
const root = () => {
  const value = mkdtempSync(join(tmpdir(), 'bmp-security-'));
  roots.push(value);
  return value;
};
const identity: BmpIdentity = {
  iss: 'codebuddy-bmp',
  aud: 'buddy-mobile',
  sub: 'synthetic',
  tenantId: 'test',
  deviceId: 'test',
  jti: 'bbb',
  scopes: ['bmp:conversation'],
  iat: 1,
  exp: 9999999999,
};
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('revokes whitespace-padded JTIs both at authentication and during a session', () => {
  const secret = randomBytes(32).toString('hex');
  vi.stubEnv('CODEBUDDY_BMP_JWT_SECRET', secret);
  vi.stubEnv('JWT_SECRET', 'other');
  const content = [{ alg: 'HS256', typ: 'JWT' }, identity]
    .map((v) => Buffer.from(JSON.stringify(v)).toString('base64url'))
    .join('.');
  const token = content + '.' + createHmac('sha256', secret).update(content).digest('base64url');
  vi.stubEnv('CODEBUDDY_BMP_REVOKED_JTIS', ', aaa,  bbb \t, ,');
  expect(authenticateBmpToken(token)).toBeNull();
  expect(bmpIdentityActive(identity)).toBe(false);
  vi.stubEnv('CODEBUDDY_BMP_REVOKED_JTIS', ', aaa, ,');
  expect(authenticateBmpToken(token)).toEqual(identity);
  expect(bmpIdentityActive(identity)).toBe(true);
});

it.each(['x', 'x'.repeat(31), 'change-me-in-production'])(
  'refuses device JWT issuance with a weak secret (%s)',
  async (secret) => {
    const store = new DeviceAuthStore(join(root(), 'devices.json'), Date.now, vi.fn());
    const keys = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ]);
    const jwk = await webcrypto.subtle.exportKey('jwk', keys.publicKey);
    const { deviceId } = await store.register(store.createPairing().pairingCode, 'test', jwk);
    const { nonce } = store.challenge(deviceId);
    const signature = Buffer.from(
      await webcrypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        Buffer.from(`${deviceId}.${nonce}`)
      )
    ).toString('base64url');
    await expect(store.verify(deviceId, nonce, signature, secret)).rejects.toMatchObject({
      status: 503,
    });
  }
);

it('fails closed on stale BMP snapshots and busy/crashed file locks', () => {
  const directory = root();
  const first = new BmpStore(directory);
  const second = new BmpStore(directory);
  const a = first.load(identity);
  const b = second.load(identity);
  a.conversations.a = { id: 'a', cursor: 0, events: [], messages: {} };
  b.conversations.b = { id: 'b', cursor: 0, events: [], messages: {} };
  first.save(identity, a);
  expect(() => second.save(identity, b)).toThrow();
  expect(Object.keys(first.load(identity).conversations)).toEqual(['a']);
  const fresh = second.load(identity);
  fresh.conversations.b = b.conversations.b;
  second.save(identity, fresh);
  expect(Object.keys(first.load(identity).conversations).sort()).toEqual(['a', 'b']);
  const file = join(directory, readdirSync(directory).find((name) => name.endsWith('.json'))!);
  mkdirSync(`${file}.lock`);
  const before = readFileSync(file, 'utf8');
  expect(() => first.save(identity, first.load(identity))).toThrow();
  expect(readFileSync(file, 'utf8')).toBe(before);
});

it('restricts upload IDs and defines an inactive disk quota', () => {
  const manifest = {
    clientUploadId: 'a_Z-9',
    mimeType: 'image/png',
    size: 1,
    sha256: 'a'.repeat(64),
  };
  expect(bmpPhotoManifest.safeParse(manifest).success).toBe(true);
  for (const clientUploadId of ['../photo', 'a/b', 'a\\b', '.', '', 'a b', 'é', 'x'.repeat(129)]) {
    expect(bmpPhotoManifest.safeParse({ ...manifest, clientUploadId }).success).toBe(false);
  }
  expect(BMP_TUS_PROFILE).toMatchObject({ enabled: false, diskQuotaBytes: 256 * 1024 * 1024 });
});

it.each([
  { secure: false, optIn: '', expected: 403 },
  { secure: false, optIn: 'false', expected: 403 },
  { secure: false, optIn: 'true', expected: 400 },
  { secure: true, optIn: '', expected: 400 },
])('guards remote device routes: %j', async ({ secure, optIn, expected }) => {
  vi.stubEnv('CODEBUDDY_ALLOW_INSECURE_DEVICE_PAIRING', optIn);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: '203.0.113.50' });
    Object.defineProperty(req, 'secure', { value: secure });
    next();
  });
  app.use(
    '/api/auth/device',
    createDeviceAuthRoutes(
      'x'.repeat(32),
      new DeviceAuthStore(join(root(), 'devices.json'), Date.now, vi.fn())
    )
  );
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const route of ['register', 'challenge', 'verify']) {
      const response = await fetch(
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/device/${route}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
          body: '{}',
        }
      );
      expect(response.status).toBe(expected === 400 && route !== 'register' ? 401 : expected);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('redacts sensitive JSON query keys including arrays and nested values without changing the request', () => {
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
  const query = {
    token: ['sensitive', 'again'],
    access_token: 'secret',
    code: { nested: 'pair' },
    page: '2',
  };
  let finish!: () => void;
  createJsonLoggingMiddleware(DEFAULT_SERVER_CONFIG)(
    { headers: {}, method: 'GET', path: '/', query } as never,
    {
      statusCode: 200,
      on: (_: string, cb: () => void) => {
        finish = cb;
      },
      getHeader: () => undefined,
    } as never,
    vi.fn()
  );
  finish();
  expect(debug).toHaveBeenCalledWith(
    'API Request',
    expect.objectContaining({
      request: expect.objectContaining({
        query: { token: '[REDACTED]', access_token: '[REDACTED]', code: '[REDACTED]', page: '2' },
      }),
    })
  );
  expect(query.token).toEqual(['sensitive', 'again']);
});

it('preserves two conversations across competing OS processes with explicit retry', async () => {
  const directory = root();
  const children = ['left', 'right'].map((id) =>
    fork(resolve('tests/fixtures/bmp/concurrent-writer.ts'), [directory, id], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
  );
  try {
    const ready = await Promise.all(children.map((child) => once(child, 'message')));
    expect(ready.map(([value]) => value)).toEqual(['ready', 'ready']);
    const results = children.map((child) => once(child, 'message'));
    children.forEach((child) => child.send('save'));
    const statuses = (await Promise.all(results)).map(([value]) => value);
    expect(statuses.sort()).toEqual(['refused', 'saved']);
    for (let index = 0; index < children.length; index++) {
      // Reload each process before its next write, regardless of which won.
      const child = children[index]!;
      const result = once(child, 'message');
      child.send('retry');
      expect((await result)[0]).toBe('saved');
    }
    expect(Object.keys(new BmpStore(directory).load(identity).conversations).sort()).toEqual([
      'left',
      'right',
    ]);
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      })
    );
  }
}, 15000);
