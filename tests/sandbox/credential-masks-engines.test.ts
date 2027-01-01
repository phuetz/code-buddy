/** Each engine really starts here: a plan alone does not prove that its mounts can be created. */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';
import { buildBubblewrapArgs, generateSeatbeltProfile, type OSSandboxConfig } from '../../src/sandbox/os-sandbox.js';
import { buildBwrapArgv, buildDefaultPolicy, buildLandlockArgv, buildSeatbeltProfile, confineSpawn } from '../../src/security/native-sandbox.js';
import { workspaceCredentialPaths } from '../../src/security/secret-files.js';
import { removeTestDir } from '../helpers/tmp.js';

const bwrap = process.platform === 'linux' &&
  spawnSync('bwrap', ['--unshare-user', '--ro-bind', '/', '/', 'true']).status === 0;
const image = process.platform === 'linux'
  ? ['busybox:latest', 'alpine:latest', 'codebuddy-workspace-sandbox:1']
    .find(name => spawnSync('docker', ['image', 'inspect', name], { stdio: 'ignore' }).status === 0)
  : undefined;

let root: string, project: string, extra: string, home: string, script1: string;
const file = (...parts: string[]) => {
  const target = path.join(...parts);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, 'fixture');
  return target;
};

beforeEach(() => {
  // The product lists full names: Windows may hand out a short one (RUNNER~1).
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'engines-')));
  project = path.join(root, 'project');
  extra = path.join(root, 'extra');
  home = path.join(root, 'home');
  fs.mkdirSync(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('CODEBUDDY_HOME', path.join(home, 'profile'));
  file(project, 'app', 'public.txt');
  file(project, 'app', '.env.local');
  file(project, 'app', '.aws', 'credentials');
  file(project, 'app', 'deep', '.kube', 'config');
  file(project, 'id_ed25519');
  file(project, 'store', 'plain.txt');
  file(extra, 'auth.json');
  file(home, 'profile', 'certs', 'server.pem');
  file(home, '.config', 'tool', 'auth.json');
  // Links: to a directory, to nothing, outside the mounted roots, and back to the project.
  fs.symlinkSync('../store', path.join(project, 'app', 'store.key'));
  fs.symlinkSync('absent', path.join(project, 'app', 'missing.key'));
  fs.symlinkSync('absent', path.join(extra, 'missing.key'));
  fs.symlinkSync(file(root, 'outside'), path.join(extra, 'outside.key'));
  fs.symlinkSync('..', path.join(project, 'app', 'self.key'));
  // Links with an ordinary name: to a folder outside, to a key, to a shared node_modules, and in a loop.
  file(root, 'dotfiles', 'app', 'auth.json');
  fs.symlinkSync(path.join(root, 'dotfiles', 'app'), path.join(home, '.config', 'app'));
  file(root, 'vault', 'deep', 'server.key');
  fs.symlinkSync(path.join(root, 'vault'), path.join(project, 'app', 'certs'));
  fs.symlinkSync(path.join(root, 'vault'), path.join(root, 'vault', 'deep', 'loop'));
  fs.symlinkSync(file(root, 'alone', 'plain.key'), path.join(project, 'app', 'note'));
  file(root, 'shared', 'node_modules', '.npmrc');
  fs.symlinkSync(path.join(root, 'shared', 'node_modules'), path.join(project, 'node_modules'));
  // Imported skills stay hidden, except the script approved for the command.
  vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', path.join(project, 'app', 'skills'));
  script1 = file(project, 'app', 'skills', 'imported-one', 'scripts', 'run.sh');
  file(project, 'app', 'skills', 'imported-one', 'scripts', 'other.sh');
});
afterEach(() => { vi.unstubAllEnvs(); removeTestDir(root); });

const open = ['project/app/public.txt', 'project/app/.env.local', 'project/app/skills/imported-one/scripts/run.sh'];
const closed = ['project/app/.aws/credentials', 'project/app/deep/.kube/config', 'project/id_ed25519', 'project/store/plain.txt',
  'project/app/store.key/plain.txt', 'project/app/missing.key', 'project/app/self.key/id_ed25519',
  'extra/auth.json', 'extra/missing.key', 'extra/outside.key', 'home/profile/certs/server.pem', 'home/.config/tool/auth.json',
  'home/.config/app/auth.json', 'dotfiles/app/auth.json', 'vault/deep/server.key', 'project/app/certs/deep/server.key', 'alone/plain.key', 'project/app/note',
  'shared/node_modules/.npmrc', 'project/node_modules/.npmrc', 'project/app/skills/imported-one/scripts/other.sh'];
/** Prints the state of every witness: it never prints a content. */
const script = 'for f in "$@"; do if test -s "$f"; then echo "read $f"; else echo "hidden $f"; fi; done';
const expected = [...open.map(name => 'read ' + name), ...closed.map(name => 'hidden ' + name)];
const run = (program: string, args: string[]) =>
  execFileSync(program, args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim().split('\n');
const names = [...open, ...closed];
const relative = (lines: string[]) => lines.map(line => line.replace(root + '/', ''));

function options(mode: 'read-only' | 'workspace-write'): OSSandboxConfig {
  const system = ['/bin', '/lib', '/lib64', '/usr'].filter(dir => fs.existsSync(dir));
  return {
    mode, workDir: path.join(project, 'app'), env: {}, timeout: 5000, limits: {}, allowNetwork: false, allowSubprocess: true,
    allowedDomains: [], excludedCommands: [], allowUnsandboxed: false,
    readOnlyPaths: mode === 'read-only' ? [...system, project, extra] : system,
    readWritePaths: mode === 'read-only' ? [] : [project, extra],
    visibleFiles: [script1],
  };
}

describe('credential masks on the real engines', () => {
  it.skipIf(process.platform === 'win32')('hides the keys of a working folder outside the project root', () => {
    const work = path.dirname(file(root, 'elsewhere', 'id_ed25519'));
    const policy = buildDefaultPolicy(project, {}, [], work);
    expect('error' in policy ? policy.error : policy.hidePaths).toContain(path.join(work, 'id_ed25519'));
  });

  it.skipIf(process.platform === 'win32')('gives the four engines one inventory', () => {
    const plan = options('workspace-write');
    const seatbelt = generateSeatbeltProfile(plan);
    const policy = buildDefaultPolicy(project, {}, [extra], path.join(project, 'app'));
    if ('error' in policy) throw new Error(policy.error);
    for (const name of closed.filter(name => !/missing|self/.test(name))) {
      const real = fs.realpathSync(path.join(root, name));
      const covered = (hidden: string[]) => hidden.some(dir => real === dir || real.startsWith(dir + '/'));
      expect(covered(policy.hidePaths), 'native ' + name).toBe(true);
      expect(covered([...seatbelt.matchAll(/\(deny file-read\* file-write\* \(subpath "([^"]+)"/g)].map(m => m[1]!)), 'seatbelt ' + name).toBe(true);
    }
    policy.visibleFiles = plan.visibleFiles;
    for (const profile of [seatbelt, buildSeatbeltProfile(policy)]) {
      expect(profile.lastIndexOf(`(allow file-read* (literal "${script1}"))`)).toBeGreaterThan(profile.lastIndexOf(`(deny file-read* file-write* (subpath "${path.join(project, 'app', 'skills')}"))`));
      expect(profile).toContain(`(subpath "${path.join(project, 'app', 'skills')}"))`);
    }
  });

  it.skipIf(process.platform === 'win32')('makes Landlock refuse a tree reached by a link to a granted folder', () => {
    const lone = path.join(root, 'lone');
    fs.mkdirSync(lone);
    fs.symlinkSync(path.join(root, 'vault'), path.join(lone, 'certs'));
    const policy = buildDefaultPolicy(lone);
    if ('error' in policy) throw new Error(policy.error);
    policy.hidePaths = policy.hidePaths.filter(hidden => hidden.startsWith(root));
    policy.readOnlyRoots = [path.join(root, 'vault')];
    expect(() => buildLandlockArgv(policy, ['true'], '/fixture/helper.py')).toThrow(/cannot mask/);
  });

  it.skipIf(process.platform === 'win32')('lists a project below the profile, and what surrounds it', () => {
    const profile = path.join(home, 'profile'), app = path.join(profile, 'app');
    const secrets = [file(app, 'id_ed25519'), file(profile, 'agents', 'deep', 'auth.json'), path.join(profile, 'certs', 'server.pem')];
    const plain = file(app, 'certs', 'server.pem');
    const hidden = workspaceCredentialPaths(['/', app], home);
    expect(hidden).toEqual(expect.arrayContaining(secrets));
    for (const visible of [profile, app, plain]) expect(hidden).not.toContain(visible);
  });

  it.skipIf(process.platform === 'win32')('hides without listing what lies past the limit outside the project', () => {
    for (let i = 0; i < 510; i++) fs.mkdirSync(path.join(root, 'vault', 'many', String(i)), { recursive: true });
    file(project, 'src', 'plain.txt');
    const hidden = workspaceCredentialPaths(['/', project], home);
    expect(hidden.some(dir => dir.startsWith(path.join(root, 'vault', 'many') + '/'))).toBe(true);
    expect(hidden).not.toContain(path.join(project, 'src'));
  });

  it('gives the real entry point the inventory of its working folder', () => {
    const work = path.dirname(file(root, 'elsewhere', 'id_ed25519'));
    const result = confineSpawn({ file: 'true', args: [], cwd: work, projectRoot: project, env: {} }, {
      // Discovery checks PATH before the injected launcher is reached.
      env: { ...process.env, PATH: root, CODEBUDDY_NATIVE_SANDBOX: 'bwrap' },
      existsSync: name => name === path.join(root, 'bwrap') || fs.existsSync(name),
      platform: process.platform === 'win32' ? 'win32' : 'linux',
      spawnSync: ((_: string, args: string[]) => ({ status: 0, stdout: args.includes('--version') ? 'bubblewrap 0.8.0' : '', stderr: '' })) as never,
    });
    if (process.platform === 'win32') {
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/bubblewrap is not available.*not executed/) });
      expect(workspaceCredentialPaths([work], home)).toContain(path.join(work, 'id_ed25519'));
      return;
    }
    expect(result.ok ? result.args : result.error).toContain(path.join(work, 'id_ed25519'));
  });

  it.skipIf(!bwrap).each(['read-only', 'workspace-write'] as const)('system bubblewrap, %s', mode => {
    const args = buildBubblewrapArgs('/bin/sh', ['-c', script, 'witness', ...names.map(name => path.join(root, name))], options(mode));
    expect(relative(run('bwrap', args))).toEqual(expected);
    expect(fs.existsSync(path.join(project, 'app', 'absent'))).toBe(false);
    expect(fs.existsSync(path.join(extra, 'absent'))).toBe(false);
  });

  it.skipIf(!bwrap)('native bubblewrap, with the whole host readable', () => {
    const policy = buildDefaultPolicy(project, {}, [extra], path.join(project, 'app'));
    if ('error' in policy) throw new Error(policy.error);
    fs.mkdirSync(policy.tmpDir, { recursive: true });
    policy.visibleFiles = [script1];
    const args = buildBwrapArgv(policy, ['/bin/sh', '-c', script, 'witness', ...names.map(name => path.join(root, name))]);
    expect(relative(run('bwrap', args))).toEqual(expected);
    expect(() => buildLandlockArgv(policy, ['true'], '/fixture/helper.py')).toThrow(/cannot mask/);
  });

  it.skipIf(!bwrap)('starts when an added folder lies below a hidden one', () => {
    const child = path.join(project, 'vault.key', 'child');
    file(child, 'plain.txt');
    const config = { ...options('read-only'), readOnlyPaths: [...options('read-only').readOnlyPaths, child] };
    const args = buildBubblewrapArgs('/bin/sh', ['-c', script, 'witness', path.join(child, 'plain.txt')], config);
    expect(relative(run('bwrap', args))).toEqual(['hidden project/vault.key/child/plain.txt']);
  });

  it.skipIf(!image)('docker, without network', () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(project, alias);
    const docker = new DockerSandbox({ image, workspaceMount: alias, readOnlyMounts: [{ source: extra, target: '/extra' }],
      networkEnabled: false, readOnly: true, visibleFiles: [script1] });
    const inside = names.map(name => name.replace(/^project/, '/workspace').replace(/^extra/, '/extra').replace(/^home/, home)
      .replace(/^(?=dotfiles|vault|alone|shared)/, root + '/'));
    const args = docker['buildDockerArgs']('cb-masks-' + process.pid, docker['config'], `set -- ${inside.join(' ')}; ${script}`, 'essai');
    args.splice(1, 0, '--pull=never');
    expect(run('docker', args).map(line => line.replace('/workspace', 'project').replace('/extra', 'extra').replace(home, 'home').replace(root + '/', '')))
      .toEqual(expected);
  }, 90_000);
});
