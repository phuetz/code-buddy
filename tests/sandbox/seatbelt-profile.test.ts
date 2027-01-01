import { resolveWorkspaceReadOnlyRoots } from '../../src/security/native-sandbox.js';
/**
 * Seatbelt (macOS sandbox-exec) profile generation.
 *
 * Pure-function coverage: the profile must be runnable on Darwin (reads
 * allowed, exec/fork allowed), confine writes to the CANONICAL writable roots
 * (macOS `/var` → `/private/var`, `/tmp` → `/private/tmp`), and keep the
 * protected metadata directories read-only inside a writable workspace.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  buildBubblewrapArgs,
  generateSeatbeltProfile,
  seatbeltProbeConfig,
  seatbeltUnreadablePaths,
  type OSSandboxConfig,
} from '../../src/sandbox/os-sandbox';

function config(overrides: Partial<OSSandboxConfig>): OSSandboxConfig {
  return {
    workDir: process.cwd(),
    readOnlyPaths: [],
    readWritePaths: [],
    allowNetwork: false,
    allowSubprocess: true,
    env: {},
    timeout: 1000,
    limits: {},
    allowedDomains: [],
    excludedCommands: [],
    allowUnsandboxed: false,
    ...overrides,
  };
}

// SBPL profiles are consumed by macOS sandbox-exec and embed POSIX paths
// (`/tmp`, `<root>/.git`); the generator is never used on Windows, where the
// `C:\…` forms would be meaningless. Pure-function coverage runs on POSIX hosts.
describe.skipIf(process.platform === 'win32')('generateSeatbeltProfile', () => {
  let realRoot: string;
  let linkRoot: string;

  beforeAll(() => {
    realRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-real-')));
    linkRoot = path.join(fs.realpathSync(os.tmpdir()), `seatbelt-link-${process.pid}-${Date.now()}`);
    fs.symlinkSync(realRoot, linkRoot, 'dir');
    fs.mkdirSync(path.join(realRoot, '.git'));
  });

  afterAll(() => {
    fs.rmSync(linkRoot, { force: true });
    fs.rmSync(realRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('is closed by default but lets a Darwin process start (reads + exec + fork)', () => {
    const profile = generateSeatbeltProfile(config({}));
    expect(profile.startsWith('(version 1)')).toBe(true);
    expect(profile).toContain('(deny default)');
    expect(profile).toContain('(allow file-read*)');
    expect(profile).toContain('(allow process-exec)');
    expect(profile).toContain('(allow process-fork)');
    expect(profile).toContain('(allow sysctl-read)');
    expect(profile).not.toContain('(allow network*)');
    expect(profile).not.toContain('(deny process-fork)');
  });

  it('grants writes on both the lexical and the canonical form of a symlinked workspace', () => {
    const profile = generateSeatbeltProfile(config({ workDir: linkRoot }));
    expect(profile).toContain(`(subpath "${linkRoot}")`);
    expect(profile).toContain(`(subpath "${realRoot}")`);
    // scratch space stays writable, minus the Code Buddy profile when it lives below (TMPDIR=/tmp)
    expect(profile).toMatch(/\(allow file-write\* (?:\(subpath "\/tmp"\)\)|\(require-all \(subpath "\/tmp"\) )/);
  });

  it('carves protected read-only metadata out of a writable root and re-denies it explicitly', () => {
    const profile = generateSeatbeltProfile(
      config({
        workDir: linkRoot,
        readWritePaths: [linkRoot],
        readOnlyPaths: ['/usr', `${linkRoot}/.git`],
      })
    );
    const gitReal = `${realRoot}/.git`;
    expect(profile).toContain(
      `(allow file-write* (require-all (subpath "${realRoot}") (require-not (subpath "${gitReal}")) (require-not (literal "${gitReal}"))))`
    );
    expect(profile).toContain(`(deny file-write* (subpath "${gitReal}"))`);
    expect(profile).toContain(`(deny file-write* (subpath "${linkRoot}/.git"))`);
    // an unrelated read-only system path never becomes a write grant
    expect(profile).not.toContain('(allow file-write* (subpath "/usr"))');
  });

  it('gives no write grant to a protected root with nested exclusions', () => {
    const profile = generateSeatbeltProfile(config({
      workDir: realRoot, readWritePaths: [realRoot], readOnlyPaths: [realRoot, path.join(realRoot, '.git')],
    }));
    expect(profile).not.toContain(`(allow file-write* (subpath "${realRoot}")`);
    expect(profile).not.toContain(`(allow file-write* (require-all (subpath "${realRoot}")`);
  });

  it('denies credential reads in both spellings even though reads are otherwise open', () => {
    const profile = generateSeatbeltProfile(config({}));
    const allowIndex = profile.indexOf('(allow file-read*)');
    const home = process.env.CODEBUDDY_HOME!;
    expect(profile).toContain(`(deny file-read* file-write* (subpath "${home}"))`);
    for (const secret of seatbeltUnreadablePaths()) {
      // The whole external profile is denied, its stores included.
      const denied = secret.startsWith(home + path.sep) ? home : secret;
      const denyLine = `(deny file-read* file-write* (subpath "${denied}"))`;
      expect(profile).toContain(denyLine);
      expect(profile).toContain(`(deny file-read* file-write* (literal "${denied}"))`);
      // later rules win in SBPL: the deny must follow the broad allow
      expect(profile.indexOf(denyLine)).toBeGreaterThan(allowIndex);
    }
    // the list is home-relative (so a symlinked $HOME gets both spellings via seatbeltPathForms)
    expect(seatbeltUnreadablePaths(linkRoot)).toContain(path.join(linkRoot, '.ssh'));
    for (const dir of ['.codebuddy', '.codex', '.grok', '.claude', '.gemini', '.config/gh', '.config/gcloud']) {
      expect(seatbeltUnreadablePaths(linkRoot)).toContain(path.join(linkRoot, dir));
      expect(profile).toContain(`(deny file-read* file-write* (subpath "${path.join(os.homedir(), dir)}"))`);
    }
  });

  it('denies both names of an existing external profile reached through a link', () => {
    const name = 'external-profile';
    fs.mkdirSync(path.join(realRoot, name));
    vi.stubEnv('CODEBUDDY_HOME', path.join(linkRoot, name));
    try {
      const profile = generateSeatbeltProfile(config({}));
      for (const root of [linkRoot, realRoot]) {
        for (const match of ['literal', 'subpath']) {
          const deny = `(deny file-read* file-write* (${match} "${path.join(root, name)}"))`;
          expect(profile.indexOf(deny), deny).toBeGreaterThan(profile.indexOf('(allow file-read*)'));
        }
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('hides imported scripts and grants only one literal read for one invocation', () => {
    const skills = path.join(realRoot, 'skills');
    const scripts = path.join(skills, 'imported-probe', 'scripts');
    fs.mkdirSync(scripts, { recursive: true });
    const approved = path.join(scripts, 'approved.sh');
    const other = path.join(scripts, 'other.sh');
    const control = path.join(realRoot, 'control.txt');
    for (const file of [control, approved, other]) fs.writeFileSync(file, 'fixture');
    vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', path.join(linkRoot, 'skills'));
    try {
      for (const visibleFiles of [[], [approved], []]) {
        const profile = generateSeatbeltProfile(config({ workDir: realRoot, visibleFiles }));
        const deny = `(deny file-read* file-write* (subpath "${skills}"))`;
        expect(profile.indexOf(deny)).toBeGreaterThan(profile.indexOf('(allow file-read*)'));
        const grants = profile.split('\n').filter(line => line.startsWith('(allow file-read* ') && line.includes(skills));
        expect(grants).toEqual(visibleFiles.map(file => `(allow file-read* (literal "${file}"))`));
        if (visibleFiles.length) expect(profile.indexOf(grants[0]!)).toBeGreaterThan(profile.indexOf(deny));

        // Isolate Seatbelt itself from the command policy and its escalation dialog.
        if (process.platform === 'darwin') {
          const output = execFileSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c',
            'for f in "$@"; do if /bin/cat "$f" >/dev/null 2>&1; then echo read; else echo denied; fi; done',
            'probe', control, approved, other], { encoding: 'utf8', timeout: 5000 });
          expect(output.trim().split('\n')).toEqual(['read', visibleFiles.length ? 'read' : 'denied', 'denied']);
        }
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('protects a not-yet-created .git under the canonical form of a symlinked root', () => {
    const missingGit = `${linkRoot}/sub/.git`; // linkRoot/sub does not exist
    const profile = generateSeatbeltProfile(
      config({ workDir: linkRoot, readWritePaths: [linkRoot], readOnlyPaths: [missingGit] })
    );
    expect(profile).toContain(`(deny file-write* (subpath "${realRoot}/sub/.git"))`);
    expect(profile).toContain(`(require-not (subpath "${realRoot}/sub/.git"))`);
  });

  it('denies access to custom credentials before the profile exists, through either spelling', () => {
    vi.stubEnv('CODEBUDDY_HOME', path.join(linkRoot, 'future', 'profile'));
    try {
      const profile = generateSeatbeltProfile(config({ workDir: linkRoot }));
      for (const root of [linkRoot, realRoot]) {
        expect(profile).not.toContain(`(deny file-read* file-write* (subpath "${root}/future/profile"))`);
        for (const store of ['sessions', 'peer-sessions', 'fleet', 'ruche', 'codebuddy.db', 'mcp-tokens.json']) {
          expect(profile).toContain(`(deny file-read* file-write* (subpath "${root}/future/profile/${store}"))`);
        }
        expect(profile).toContain(`(deny file-write* (subpath "${root}/future/profile"))`);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('masks private workspace names and keeps project settings readable', () => {
    const project = path.join(realRoot, 'project');
    const nested = path.join(project, 'sub');
    fs.mkdirSync(nested, { recursive: true });
    vi.stubEnv('CODEBUDDY_HOME', realRoot);
    try {
      const privateFiles = ['mcp-tokens.json', 'id_ed25519', '.git-credentials', 'ID_RSA', 'auth.json'];
      for (const name of [...privateFiles, '.env', '.env.local', 'settings.json']) fs.writeFileSync(path.join(nested, name), 'fixture');
      expect(resolveWorkspaceReadOnlyRoots(project)).toEqual([]);
      expect(resolveWorkspaceReadOnlyRoots(path.join(realRoot, 'sessions'))).toHaveProperty('error');
      const options = config({ workDir: project, readWritePaths: [project] });
      const profile = generateSeatbeltProfile(options);
      expect(profile).not.toContain(`(deny file-read* file-write* (subpath "${realRoot}"))`);
      expect(seatbeltUnreadablePaths()).not.toContain(path.join(os.homedir(), '.config'));
      const args = buildBubblewrapArgs('pwd', [], options);
      for (const name of privateFiles) {
        const file = path.join(nested, name);
        expect(profile).toContain(`(deny file-read* file-write* (literal "${file}"))`);
        const i = args.indexOf(file);
        expect(args.slice(i - 2, i)).toEqual(['--ro-bind', '/dev/null']);
      }
      for (const name of ['.env', '.env.local', 'settings.json']) {
        expect(args).not.toContain(path.join(nested, name));
        expect(profile).not.toContain(path.join(nested, name));
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it('probes with a representative workspace-write profile (carve-outs + denies present)', () => {
    const scratch = fs.mkdtempSync(path.join(realRoot, 'probe-'));
    vi.stubEnv('TMPDIR', scratch);
    try {
      expect(fs.readdirSync(scratch)).toEqual([]);
      const probe = seatbeltProbeConfig();
      const profile = generateSeatbeltProfile(probe);
      expect(profile).toContain('(require-all (subpath');
      expect(profile).toContain(`(require-not (subpath "${scratch}/.git"))`);
      expect(profile).toContain(`(deny file-write* (subpath "${scratch}/.git"))`);
      expect(profile).toContain('(deny file-read* file-write* (subpath');
      expect(profile).not.toContain('(allow file-write* (subpath "/usr"))');
    } finally { vi.unstubAllEnvs(); }
  });

  it('opens the network and denies forking only when asked', () => {
    const profile = generateSeatbeltProfile(config({ allowNetwork: true, allowSubprocess: false }));
    expect(profile).toContain('(allow network*)');
    expect(profile).toContain('(deny process-fork)');
  });
});

describe.skipIf(process.platform === 'win32')('generateSeatbeltProfile in read-only mode', () => {
  it('grants no write access to a working directory inside the read-only workspace', () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'seatbelt-ro-')));
    const sub = path.join(repo, 'packages', 'app');
    fs.mkdirSync(sub, { recursive: true });
    try {
      const profile = generateSeatbeltProfile(config({ mode: 'read-only', workDir: sub, readOnlyPaths: [repo] }));
      const grants = profile.split('\n').filter((line) => line.startsWith('(allow file-write*') && line.includes(sub));
      expect(grants).toEqual([]);
      // Scratch space stays writable, without the workspace it contains.
      expect(profile).toContain(`(require-not (subpath "${repo}"))`);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === 'win32')('credential inventory across backends', () => {
  it.each([['inside', false], ['outside', false], ['inside', true]] as const)('compares the four plans with a profile %s, dangling link %s', async (location, dangling) => {
    const { DockerSandbox } = await import('../../src/sandbox/docker-sandbox.js');
    const { buildDefaultPolicy } = await import('../../src/security/native-sandbox.js');
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plans-')));
    const project = path.join(root, 'project'), extra = path.join(root, 'extra');
    const alias = path.join(root, 'alias'), home = path.join(root, 'home');
    const profile = path.join(location === 'inside' ? project : home, 'profile');
    const sub = path.join(project, 'app');
    const fixture = (file: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'fixture');
      return file;
    };
    vi.stubEnv('HOME', home);
    vi.stubEnv('CODEBUDDY_HOME', profile);
    try {
      const expected = [fixture(path.join(project, 'id_ed25519')), fixture(path.join(sub, '.git-credentials')),
        fixture(path.join(extra, 'auth.json')), path.join(extra, 'vault.key'),
        fixture(path.join(project, 'material'))];
      fs.mkdirSync(home, { recursive: true });
      fs.symlinkSync(project, alias);
      // Nothing can be read, nor mounted, through a link without a mounted target. Seatbelt still denies its name.
      const nameOnly = [path.join(extra, 'external.key')];
      if (dangling) {
        nameOnly.push(path.join(project, 'missing.key'));
        fs.symlinkSync('absent', path.join(project, 'missing.key'));
      }
      fs.symlinkSync('material', path.join(project, 'id_rsa'));
      fs.mkdirSync(path.join(extra, 'vault.key'));
      const publicFile = fixture(path.join(project, '.env'));
      const outside = fixture(path.join(root, 'outside'));
      fs.symlinkSync(outside, path.join(extra, 'external.key'));
      const stores = ['devices.json', 'vapid.json', 'server.env', 'skill-signing/key.pem', 'companion/migration.key',
        'mcp-tokens.json'].map(name => fixture(path.join(profile, name)));
      const personal = ['.pypirc', '.env', 'credentials.enc'].map(name => fixture(path.join(home, name)));
      if (location === 'inside') expected.push(profile);
      const opts = config({ mode: 'read-only', workDir: sub, readOnlyPaths: [alias, extra] });
      const native = buildDefaultPolicy(alias, {}, [extra]);
      if ('error' in native) throw Error(native.error);
      if (location === 'outside') expect(native.hidePaths).toContain(profile);
      expect(native.hidePaths).toContain(outside);
      const seatbelt = generateSeatbeltProfile(opts);
      const linux = buildBubblewrapArgs('pwd', [], opts);
      const docker = new DockerSandbox({ workspaceMount: alias, readOnlyMounts: [{ source: extra, target: '/added' }] });
      const args = docker['buildDockerArgs']('fixture', docker['config'], 'pwd', 'fixture');
      const target = (file: string) => file.replace(project, '/workspace').replace(extra, '/added');
      const mount = (file: string) => file === profile || file.endsWith('vault.key')
        ? target(file) + ':ro,nosuid,nodev,noexec' : 'type=bind,source=/dev/null,target=' + target(file) + ',readonly';
      const files = [...new Set([...expected, ...nameOnly, ...stores, publicFile])];
      const plans = {
        native: files.filter(file => native.hidePaths.includes(file) ||
          (location === 'outside' && stores.includes(file) && native.hidePaths.includes(profile))),
        seatbelt: files.filter(file => seatbelt.includes(`(deny file-read* file-write* (literal "${file}"))`) ||
          (stores.includes(file) && location === 'outside' && seatbelt.includes(`(deny file-read* file-write* (subpath "${profile}"))`))),
        bubblewrap: files.filter(file => linux.some((arg, i) => arg === file.replace(project, alias) &&
          ['--tmpfs', '/dev/null'].includes(linux[i - 1]!))),
        docker: files.filter(file => args.includes(mount(file))),
      };
      for (const [name, plan] of Object.entries(plans)) {
        expect.soft(plan, name).toEqual([...expected, ...(name === 'seatbelt' ? nameOnly : []),
          ...(location === 'outside' && ['native', 'seatbelt'].includes(name) ? stores : [])]);
      }
      for (const file of [...personal, path.join(home, '.credentials.json'), '/etc/shadow', '/etc/gshadow']) expect.soft(seatbelt).toContain(`(deny file-read* file-write* (literal "${file}"))`);
      expect(args.join(' ')).not.toContain('/workspace/profile/');
      expect(args.join(' ')).not.toContain(home);
      expect(args.join(' ')).not.toContain(outside);
      expect(linux).not.toContain(outside);
    } finally { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); }
  });
});

it.skipIf(process.platform === 'win32')('protects an unreadable directory and continues with its sibling', async ctx => {
  const { workspaceCredentialPaths } = await import('../../src/security/secret-files.js');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-')));
  const closed = path.join(root, 'closed'), sibling = path.join(root, 'auth.json');
  fs.mkdirSync(closed, { mode: 0 });
  fs.writeFileSync(sibling, 'fixture');
  try {
    try { fs.accessSync(closed, fs.constants.R_OK); } catch {
      expect(workspaceCredentialPaths([root])).toEqual(expect.arrayContaining([closed, sibling]));
      return;
    }
    ctx.skip('A privileged process can read mode 000');
  } finally { fs.chmodSync(closed, 0o700); fs.rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform === 'win32')('protects an additional mount already covered by a private directory', async () => {
  const { DockerSandbox } = await import('../../src/sandbox/docker-sandbox.js');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plans-')));
  const child = path.join(root, 'vault.key', 'child'), alias = path.join(root, 'alias');
  try {
    fs.mkdirSync(child, { recursive: true });
    fs.symlinkSync(child, alias);
    const docker = new DockerSandbox({ workspaceMount: root, readOnlyMounts: [{ source: alias, target: '/added' }] });
    const args = docker['buildDockerArgs']('fixture', docker['config'], 'pwd', 'fixture');
    expect.soft(args.join(' ')).not.toContain('target=/added');
    const linux = buildBubblewrapArgs('pwd', [], config({ mode: 'read-only', workDir: root, readOnlyPaths: [alias] }));
    expect(linux.some((arg, i) => arg === alias && linux[i - 1] === '--tmpfs')).toBe(true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
