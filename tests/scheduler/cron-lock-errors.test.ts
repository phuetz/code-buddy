import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { tryCronLock, withCronLock } from '../../src/scheduler/cron-lock.js';
import { logger } from '../../src/utils/logger.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cron-errors-'));
  file = join(dir, 'jobs.json');
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

// Root bypasses POSIX mode bits. Windows uses ACLs.
it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)
  .each([0o500, 0o000])('rejects inaccessible directory mode %i on the first attempt', async mode => {
    chmodSync(dir, mode);
    try {
      expect(() => tryCronLock(file)).toThrow(file + '.lock.sqlite');
      const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValue(11000);
      await expect(withCronLock(file, async () => {})).rejects.toThrow(/EACCES|permission denied/i);
      expect(clock).toHaveBeenCalledOnce();
    } finally { chmodSync(dir, 0o700); }
  });

it('names the corrupt registry lock and gives offline recovery instructions', () => {
  writeFileSync(file + '.lock.sqlite', 'not a sqlite database');
  expect(() => tryCronLock(file)).toThrow(file + '.lock.sqlite');
  expect(() => tryCronLock(file)).toThrow(/stop.*remove.*cron-fiable/i);
});

it.each([10, 14])('retries temporary SQLite error %i on writable storage', async errcode => {
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(() => {
    throw Object.assign(new Error('sharing violation'), { errcode });
  });
  const update = vi.fn(async () => {});
  await withCronLock(file, update);
  expect(update).toHaveBeenCalledOnce();
});

it('keeps the last cause and path after the retry budget expires', async () => {
  vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(1).mockReturnValue(11000);
  const last = Object.assign(new Error('last sharing violation'), { code: 'EACCES' });
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementationOnce(() => {
    throw Object.assign(new Error('busy'), { errcode: 5 });
  }).mockImplementation(() => { throw last; });
  await expect(withCronLock(file, async () => {})).rejects.toMatchObject({
    message: expect.stringContaining(file + '.lock.sqlite'), cause: last,
  });
});

it('warns once a minute for a live legacy owner without blocking acquisition', async () => {
  const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = once(child, 'exit');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    mkdirSync(file + '.lock');
    writeFileSync(join(file + '.lock', child.pid + '-' + randomUUID()), '');
    for (let i = 0; i < 3; i++) tryCronLock(file)!();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(/legacy.*stop/i);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
    tryCronLock(file)!();
    expect(warn).toHaveBeenCalledTimes(2);
  } finally { child.stdin.end(); await exited; }
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61000);
  tryCronLock(file)!();
  expect(warn).toHaveBeenCalledTimes(2);
});

const probe = `
  import { tryCronLock } from './src/scheduler/cron-lock.ts';
  const original = process.emitWarning;
  tryCronLock(process.argv[1])();
  tryCronLock(process.argv[1])();
  if (process.emitWarning !== original) throw new Error('warning handler not restored');
  process.emitWarning('unrelated', 'ExperimentalWarning');
  process.emitWarning('SQLite is an experimental feature and might change at any time', 'ExperimentalWarning');
`;

it('suppresses only the first SQLite load warning and restores the handler', () => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe, file],
    { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '0' } });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain('ExperimentalWarning: unrelated');
  expect(result.stderr.match(/ExperimentalWarning: SQLite/g)).toHaveLength(1);
});

it.skipIf(!process.allowedNodeEnvironmentFlags.has('--no-experimental-sqlite'))('explains missing node:sqlite', () => {
  const result = spawnSync(process.execPath, ['--no-experimental-sqlite', '--import', 'tsx', '--input-type=module', '-e', probe, file],
    { encoding: 'utf8' });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Node.*22\.23\.4.*node:sqlite/);
});
