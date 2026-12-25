/**
 * docs/deployment.md: `--port` "also settable via PORT", `PORT` "overridden by
 * --port". The `server` command declared `--port` with a Commander default
 * ("3000"), so `options.port` was always set and `PORT=34219 buddy server`
 * still tried port 3000 (EADDRINUSE when 3000 is taken, or the wrong port).
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect } from 'vitest';

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForHealth(port: number, deadlineMs: number): Promise<boolean> {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.status > 0) return true;
    } catch {
      /* not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
}

describe('buddy server honours PORT', () => {
  it('listens on PORT when --port is not given', async () => {
    const port = await freePort();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-server-port-home-'));
    const env = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR'),
    );
    const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('src/index.ts'), 'server', '--host', '127.0.0.1', '--no-auth'], {
      cwd: process.cwd(),
      env: { ...env, PORT: String(port), CODEBUDDY_DISABLE_MCP: 'true', LOG_LEVEL: 'error', NO_COLOR: '1', HOME: home, USERPROFILE: home },
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    try {
      expect(await waitForHealth(port, 45_000)).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 10_000);
          child.once('close', () => { clearTimeout(timer); resolve(); });
          child.kill('SIGTERM');
        });
      }
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 90_000);
});
