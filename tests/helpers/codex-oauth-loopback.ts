import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';

const portsUsed = new Set<number>();

export function requestOauthCallback(url: URL, host = url.host, hostname = '127.0.0.1', authorization?: string): Promise<{ status: number; body: string }> {
  portsUsed.add(Number(url.port));
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname, port: url.port, path: url.pathname + url.search, agent: false,
      headers: { Host: host, Connection: 'close', ...(authorization ? { Authorization: authorization } : {}) },
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => { resolve({ status: res.statusCode!, body }); });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(3000, () => { req.destroy(new Error('Local callback request timed out')); });
  });
}

async function connectionRefused(port: number, host: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host });
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') resolve(true);
      else if (error.code === 'ECONNRESET') resolve(false); // close raced the probe, retry until refused
      else reject(error);
    });
    socket.setTimeout(500, () => { socket.destroy(new Error('Loopback probe timed out')); });
  });
}

export async function waitForOauthListenerClosed(port: number, host: string, timeoutMs = 3000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await connectionRefused(port, host)) return;
    if (performance.now() >= deadline) break;
    await delay(20);
  }
  throw new Error(`OAuth listener ${host}:${port} still accepts connections after ${timeoutMs} ms`);
}

/** Serialize the real fixed-port suites across Vitest fork workers only. */
export function serializeCodexOauthLoopbackTests(): void {
  const lock = path.join(os.tmpdir(), 'codebuddy-codex-oauth-loopback.lock');
  let owned = false;

  beforeAll(async () => {
    const deadline = performance.now() + 30000;
    for (;;) {
      try {
        await fs.mkdir(lock);
        owned = true;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (performance.now() >= deadline) throw new Error(`Timed out acquiring OAuth test lock: ${lock}`);
        await delay(20);
      }
    }
  }, 35000);

  beforeEach(() => { portsUsed.clear(); });

  // outcome settles before close() has necessarily released both listeners.
  // Keep the file lock until all tests and their real network cleanup finish.
  afterEach(async () => {
    if (!owned) return;
    await Promise.all([...portsUsed].flatMap((port) =>
      ['127.0.0.1', '::1'].map((host) => waitForOauthListenerClosed(port, host))));
  });
  afterAll(async () => {
    if (owned) {
      await fs.rmdir(lock);
      owned = false;
    }
  });
}
