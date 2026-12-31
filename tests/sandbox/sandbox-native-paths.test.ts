import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSandboxConfigForMode, projectMetadataReadOnlyPaths } from '../../src/sandbox/os-sandbox.js';
import {
  confineSpawn, isUnsafeSandboxRoot, resolveLinkedGitReadOnlyRoots, runtimeSocketsToMask,
  setNativeSandboxAdditionalPaths, type NativeSandboxCapabilities,
} from '../../src/security/native-sandbox.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

// Simulate the spelling returned by the native resolver on an NTFS volume
// with short names. The JavaScript resolver sees distinct, existing paths.
let root: string;
let project: string;
let home: string;
let short: string;
let long: string;
const aliases = new Map<string, string>();
beforeEach(() => {
  root = realpathSync(makeTmpDir('sandbox-alias-'));
  project = join(root, 'project');
  home = join(root, 'home');
  short = join(root, 'WORKSP~1');
  long = join(root, 'workspace expanded');
  for (const dir of [project, home, short, long]) mkdirSync(dir);
  const native = realpathSync.native;
  aliases.set(short, long);
  vi.spyOn(realpathSync, 'native').mockImplementation(target => {
    const file = String(target);
    for (const [prefix, expanded] of aliases) {
      if (file === prefix || file.startsWith(prefix + sep)) return native(expanded + file.slice(prefix.length));
    }
    return native(target);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  aliases.clear();
  setNativeSandboxAdditionalPaths([]);
  removeTmpDir(root);
});

it('refuses a short writable alias of a protected directory', () => {
  const hidden = join(home, '.ssh');
  mkdirSync(hidden);
  aliases.set(short, hidden);
  expect(isUnsafeSandboxRoot(short, home, { env: {} })).toBe(true);
});

it('masks the expanded path to the agent socket', () => {
  const file = join(short, 'fixture');
  writeFileSync(join(long, 'fixture'), '');
  expect(runtimeSocketsToMask({ env: { SSH_AUTH_SOCK: file }, existsSync: p => p === file })).toEqual([join(long, 'fixture')]);
});

it('mounts linked Git metadata at its expanded location', () => {
  writeFileSync(join(project, '.git'), 'gitdir: ' + short);
  expect(resolveLinkedGitReadOnlyRoots(project, { homedir: () => home, env: {} })).toEqual([long]);
});

const caps: NativeSandboxCapabilities = {
  platform: 'linux', bwrapPath: '/usr/bin/bwrap', bwrapUsable: true, bwrapVersion: null,
  bwrapUnusableReason: null, landlockAbi: 7, pythonPath: '/usr/bin/python3',
  sandboxExecPath: null, recommended: 'bwrap', reason: 'fixture',
};

it('rejects a profile in an additional writable alias with Landlock', () => {
  setNativeSandboxAdditionalPaths([short]);
  const profile = join(long, 'profile');
  mkdirSync(profile);
  const result = confineSpawn({ file: 'sh', args: [], cwd: project, env: {} }, {
    env: { CODEBUDDY_NATIVE_SANDBOX: 'landlock', CODEBUDDY_HOME: profile }, capabilities: caps,
    helperPath: 'fixture', homedir: () => home, existsSync: p => p === short || p === profile,
  });
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/profile/i) });
});

it('changes directory to the expanded child independently of the project root', () => {
  for (const dir of [short, long]) mkdirSync(join(dir, 'child'));
  const result = confineSpawn({ file: 'sh', args: [], cwd: join(short, 'child'), projectRoot: long, env: {} }, {
    env: { CODEBUDDY_NATIVE_SANDBOX: 'bwrap' }, capabilities: caps, homedir: () => home, existsSync: () => false,
  });
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.args[result.args.indexOf('--chdir') + 1]).toBe(join(long, 'child'));
});

it.each(['.codebuddy', '.git'])('keeps nested %s under a short workspace read-only', name => {
  for (const dir of [short, long]) mkdirSync(join(dir, 'child', name), { recursive: true });
  expect(projectMetadataReadOnlyPaths(short)).toContain(join(short, 'child', name));
});

it('uses expanded working and writable paths', async () => {
  const config = await createSandboxConfigForMode('workspace-write', short);
  expect(config.workDir).toBe(long);
  expect(config.readWritePaths).toContain(long);
});

it('keeps linked dependencies read-only under their expanded directory', async () => {
  const target = join(long, 'node_modules');
  const link = join(project, 'node_modules');
  mkdirSync(target);
  symlinkSync(short, link, 'junction');
  aliases.set(link, target);
  expect((await createSandboxConfigForMode('workspace-write', project)).readOnlyPaths).toContain(target);
});

it.skipIf(process.platform !== 'linux')('mounts the resolved Node bin directory without its parent', async () => {
  const bin = join(long, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'node'), '');
  aliases.set(process.execPath, join(bin, 'node'));
  const config = await createSandboxConfigForMode('read-only', project);
  expect(config.readOnlyPaths).toContain(bin);
  expect(config.readOnlyPaths).not.toContain(long);
});
