import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createSandboxConfigForMode } from '../../src/sandbox/os-sandbox.js';
import { setNativeSandboxAdditionalPaths } from '../../src/security/native-sandbox.js';
import { executeInWorkspaceSandbox } from '../../src/tools/bash/execution-policy.js';
import { requireLinuxSandbox } from '../helpers/sandbox-availability.js';

const run = promisify(execFile);
let root: string;
let main: string;
let linked: string;
let ext: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'git-readonly-'));
  main = join(root, 'principal'); linked = join(root, 'liee'); ext = join(root, 'ext');
  mkdirSync(main); mkdirSync(ext);
  await run('git', ['init', '-q', main]);
  await run('git', ['-C', main, 'config', 'user.name', 'QA']);
  await run('git', ['-C', main, 'config', 'user.email', 'qa@example.invalid']);
  writeFileSync(join(main, 'base.txt'), 'base\n');
  await run('git', ['-C', main, 'add', '--', 'base.txt']);
  await run('git', ['-C', main, 'commit', '-qm', 'test: base']);
  await run('git', ['-C', main, 'worktree', 'add', '-qb', 'preuve', linked]);
  writeFileSync(join(ext, 'rapport.txt'), 'ok\n');
  writeFileSync(join(main, 'private.txt'), 'main workspace must stay hidden');
  setNativeSandboxAdditionalPaths([ext]);
});
afterEach(() => {
  setNativeSandboxAdditionalPaths([]);
  rmSync(root, { recursive: true, force: true });
});

it.each(['read-only', 'workspace-write'] as const)('adds linked metadata reads and mounts --add-dir according to the %s profile', async mode => {
  const config = await createSandboxConfigForMode(mode, linked);
  const existingCanonical = (paths: string[]) => paths.filter(candidate => existsSync(candidate))
    .map(candidate => realpathSync.native(candidate));
  const reads = existingCanonical(config.readOnlyPaths ?? []);
  const writes = existingCanonical(config.readWritePaths ?? []);
  const metadata = realpathSync.native(join(main, '.git'));
  const external = realpathSync.native(ext);
  expect(reads).toEqual(expect.arrayContaining([metadata, realpathSync.native(join(metadata, 'worktrees', 'liee'))]));
  expect(reads).not.toContain(realpathSync.native(main));
  expect(writes).not.toContain(metadata);
  if (mode === 'read-only') {
    expect(reads).toContain(external);
    expect(writes).not.toContain(external);
  } else {
    expect(writes).toContain(external);
    expect(reads).not.toContain(external);
  }
});

it('explains unsafe Git linkage without running the shell', async () => {
  const unsafe = process.platform === 'win32' ? parse(linked).root : '/etc';
  // Git hides this file on Windows, and a hidden file cannot be truncated in place.
  rmSync(join(linked, '.git'));
  writeFileSync(join(linked, '.git'), `gitdir: ${unsafe}\n`);
  const result = await executeInWorkspaceSandbox('git status', linked, 10_000);
  expect(result.available).toBe(false);
  expect(result.reason).toMatch(/Git|metadata/i);
  expect(result.reason).toMatch(/refus|unsafe/i);
});

it.skipIf(process.platform !== 'linux')('reads status, log, diff and writes to add-dir in the default sandbox while metadata writes and main siblings remain denied', async context => {
  requireLinuxSandbox(context);
  const before = readFileSync(join(main, '.git/config'), 'utf8');
  writeFileSync(join(linked, 'base.txt'), 'changed\n');
  const result = await executeInWorkspaceSandbox(`git status --short && git log -1 --format=%s && git diff -- base.txt && printf 'livre\\n' > '${ext}/rapport.txt' && cat '${ext}/rapport.txt'`, linked, 15_000);
  expect(result, JSON.stringify(result)).toMatchObject({ available: true, result: { exitCode: 0, sandboxed: true } });
  expect(result.result?.stdout).toContain('test: base');
  expect(result.result?.stdout).toContain('+changed');
  expect(result.result?.stdout).toContain('livre');
  expect(readFileSync(join(ext, 'rapport.txt'), 'utf8')).toBe('livre\n');
  const denied = await executeInWorkspaceSandbox(`printf bad > '${main}/.git/config'; printf bad > '${main}/.git/NEW'; cat '${main}/private.txt'`, linked, 15_000);
  expect(denied.available).toBe(true);
  expect(denied.result?.exitCode).not.toBe(0);
  expect(readFileSync(join(main, '.git/config'), 'utf8')).toBe(before);
  expect(existsSync(join(main, '.git/NEW'))).toBe(false);
  expect(denied.result?.stdout).not.toContain('main workspace must stay hidden');
});
