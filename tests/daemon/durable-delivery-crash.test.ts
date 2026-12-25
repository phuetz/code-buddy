import { mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { DurableDeliveryStore } from '../../src/daemon/durable-delivery-store.js';

const fixture = resolve('tests/fixtures/durable-delivery/process.ts');
function child(dir: string, action: string) {
  return spawnSync(process.execPath, ['--import', 'tsx', fixture, dir, action], {
    encoding: 'utf8', timeout: 15_000, env: process.env,
  });
}

describe.skipIf(process.platform === 'win32')('durable storage crash recovery (POSIX signals)', () => {
  it.each([['pending-crash', 0, 1], ['sending-crash', 1, 2]] as const)(
    'recovers %s in a second process with the same storage', (phase, recovered, attempts) => {
      const dir = mkdtempSync(join(process.env.HOME!, 'crash-'));
      const first = child(dir, phase);
      expect(first.error).toBeUndefined();
      expect(first.signal).toBe('SIGKILL');
      const second = child(dir, 'resume');
      expect(second.error).toBeUndefined();
      expect(second.status, second.stderr).toBe(0);
      const result = JSON.parse(second.stdout) as { recovered: number; claimed: { payload: string; state: string; attempts: number } };
      expect(result.recovered).toBe(recovered);
      expect(result.claimed).toMatchObject({ payload: 'body', state: 'sending', attempts });
    },
  );
  it('excludes a second process until the first is killed', async () => {
    const dir = mkdtempSync(join(process.env.HOME!, 'lock-'));
    const first = spawn(process.execPath, ['--import', 'tsx', fixture, dir, 'hold'], { env: process.env });
    try {
      const [chunk] = await Promise.race([
        once(first.stdout, 'data'),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('worker did not acquire lock')), 10_000).unref()),
      ]);
      expect(String(chunk)).toBe('locked\n');
      const second = new DurableDeliveryStore(dir);
      try {
        expect(first.exitCode, 'lock holder exited prematurely').toBeNull();
        expect(() => second.acquireWorker()).toThrow();
        const exited = once(first, 'exit');
        first.kill('SIGKILL');
        await exited;
        expect(() => second.acquireWorker()).not.toThrow();
      } finally { second.close(); }
    } finally {
      if (first.exitCode === null && first.signalCode === null) first.kill('SIGKILL');
    }
  });
  it('keeps the process lock after another local store opens and closes', () => {
    const dir = mkdtempSync(join(process.env.HOME!, 'lock-local-'));
    const first = new DurableDeliveryStore(dir);
    first.acquireWorker();
    try {
      const second = new DurableDeliveryStore(dir);
      second.close();
      const contender = child(dir, 'try-lock');
      expect(contender.status, contender.stderr).not.toBe(0);
    } finally { first.close(); }
  });
});
