import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => userData.dir, getVersion: () => 'test' } }));

// A new process each time: the logger remembers its last file.
async function start() {
  vi.resetModules();
  userData.dir = mkdtempSync(join(tmpdir(), 'quit-log-'));
  return { ...await import('../src/main/quit-deadline'), ...await import('../src/main/utils/logger') };
}

afterEach(() => {
  rmSync(userData.dir, { recursive: true, force: true });
});

/** What the disk holds at the very moment the application leaves. */
const onDisk = () => readdirSync(join(userData.dir, 'logs'))
  .map((name) => readFileSync(join(userData.dir, 'logs', name), 'utf8')).join('');
const seenAtExit = ({ boundQuit }: Awaited<ReturnType<typeof start>>) => new Promise<string>((resolve) => {
  boundQuit(() => resolve(onDisk()), () => 'one window', 50);
});

it('has the last diagnostic on disk when it leaves, after the log was closed', async () => {
  const app = await start();
  app.logError('ordinary line');
  const file = app.getLogFilePath()!;
  app.closeLogFile();
  expect(await seenAtExit(app)).toContain('Active: one window');
  expect(readdirSync(join(userData.dir, 'logs'))).toHaveLength(1);
  expect(readFileSync(file, 'utf8')).toContain('[ERROR] [App] Still alive 50 ms');
});

it('creates the file when nothing had been logged', async () => {
  const app = await start();
  expect(await seenAtExit(app)).toContain('Active: one window');
});
