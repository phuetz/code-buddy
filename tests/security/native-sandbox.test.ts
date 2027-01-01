import { mkdirSync, realpathSync } from 'node:fs';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_SANDBOX_ENV,
  setNativeSandboxAdditionalPaths,
  buildBwrapArgv,
  buildLandlockArgv,
  buildSeatbeltArgv,
  buildSeatbeltProfile,
  clearNativeSandboxCache,
  confineSpawn,
  formatDoctorLine,
  isNativeSandboxEnabled,
  requestedNativeSandboxBackend,
  type NativeSandboxCapabilities,
  type NativeSandboxPolicy,
} from '../../src/security/native-sandbox.js';

// /home can resolve through the macOS automounter, unlike these simulated roots.
const HOME = '/fixture/me';
const PROJECT = `${HOME}/work/my project`;
const TMP = `${PROJECT}/.codebuddy-native-sandbox-tmp`;

function policy(overrides: Partial<NativeSandboxPolicy> = {}): NativeSandboxPolicy {
  return {
    projectRoot: PROJECT,
    tmpDir: TMP,
    homeDir: HOME,
    chdir: PROJECT,
    network: false,
    hidePaths: [
      '/etc',
      `${HOME}/.ssh`,
      `${HOME}/.codebuddy`,
      `${HOME}/.gnupg`,
    ],
    readOnlyRoots: ['/usr', '/bin', '/lib', '/proc', '/dev'],
    ...overrides,
  };
}

function linuxCaps(overrides: Partial<NativeSandboxCapabilities> = {}): NativeSandboxCapabilities {
  return {
    platform: 'linux',
    bwrapPath: null,
    bwrapVersion: null,
    bwrapUsable: false,
    bwrapUnusableReason: 'injected: bwrap absent',
    landlockAbi: null,
    sandboxExecPath: null,
    pythonPath: null,
    recommended: 'none',
    reason: 'injected: no backend',
    ...overrides,
  };
}

afterEach(() => {
  clearNativeSandboxCache();
  delete process.env[NATIVE_SANDBOX_ENV];
});

describe('CODEBUDDY_NATIVE_SANDBOX flag', () => {
  it('is disabled when the variable is absent, empty, or an explicit off token', () => {
    expect(isNativeSandboxEnabled({})).toBe(false);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: '' })).toBe(false);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: '0' })).toBe(false);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: 'false' })).toBe(false);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: 'off' })).toBe(false);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: 'no' })).toBe(false);
  });

  it('is enabled for true/1 and for an explicit backend name', () => {
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: 'true' })).toBe(true);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: '1' })).toBe(true);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: 'bwrap' })).toBe(true);
    expect(isNativeSandboxEnabled({ [NATIVE_SANDBOX_ENV]: 'landlock' })).toBe(true);
    expect(requestedNativeSandboxBackend({ [NATIVE_SANDBOX_ENV]: 'bwrap' })).toBe('bwrap');
    expect(requestedNativeSandboxBackend({ [NATIVE_SANDBOX_ENV]: 'true' })).toBe('auto');
  });
});

describe('buildBwrapArgv', () => {
  it('emits the expected argv for a given policy, keeping spaced paths as single tokens', () => {
    const argv = buildBwrapArgv(policy(), ['bash', '-c', 'echo ok']);
    expect(argv[0]).toBe('--die-with-parent');
    expect(argv).toContain('--unshare-net');
    expect(argv).toContain('--ro-bind');
    expect(argv).toContain('--bind');
    expect(argv).toContain(PROJECT);
    expect(argv).toContain(TMP);
    expect(argv).toContain('--');
    expect(argv.slice(-3)).toEqual(['bash', '-c', 'echo ok']);
    expect(argv.filter((token) => token === PROJECT)).toHaveLength(3); // bind src+dest + chdir
    expect(argv.some((token) => token.includes('my project') && token.includes(' '))).toBe(true);
  });

  it('never mounts sensitive paths as writable binds', () => {
    const argv = buildBwrapArgv(policy(), ['/bin/echo', 'ok']);
    const binds: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--bind' || argv[i] === '--bind-try' || argv[i] === '--dev-bind') {
        const src = argv[i + 1];
        const dest = argv[i + 2];
        if (src) binds.push(src);
        if (dest) binds.push(dest);
      }
    }
    expect(binds).toEqual([PROJECT, PROJECT]);
    expect(binds.some((p) => p === '/etc' || p.endsWith('/.ssh') || p.endsWith('/.codebuddy'))).toBe(
      false,
    );
    expect(argv).toContain('--tmpfs');
    expect(argv).toContain('/etc');
    expect(argv).toContain(`${HOME}/.ssh`);
    expect(argv).toContain(`${HOME}/.codebuddy`);
  });

  it('does not unshare the network when the policy allows it', () => {
    const argv = buildBwrapArgv(policy({ network: true }), ['true']);
    expect(argv).not.toContain('--unshare-net');
  });
});

describe('buildLandlockArgv', () => {
  it('prefixes the helper and keeps spaced project paths intact', () => {
    const helper = '/opt/codebuddy/landlock-confine.py';
    const argv = buildLandlockArgv(policy(), ['bash', '-c', 'echo ok'], helper);
    expect(argv[0]).toBe(helper);
    expect(argv).toContain('--project');
    expect(argv).toContain(PROJECT);
    expect(argv).toContain('--tmp');
    expect(argv).toContain(TMP);
    expect(argv).toContain('--');
    expect(argv.slice(-3)).toEqual(['bash', '-c', 'echo ok']);
    expect(argv).not.toContain('--network');
    expect(argv.includes(`${HOME}/.ssh`)).toBe(false);
    expect(argv.includes('/etc')).toBe(false);
  });
});

describe('buildSeatbeltArgv', () => {
  it('passes the profile as one -p argument so spaced paths stay quoted inside it', () => {
    const profile = buildSeatbeltProfile(policy());
    const argv = buildSeatbeltArgv(profile, ['bash', '-c', 'echo ok']);
    expect(argv[0]).toBe('-p');
    expect(argv[1]).toBe(profile);
    expect(argv.slice(2)).toEqual(['bash', '-c', 'echo ok']);
    expect(profile).toContain(`(subpath "${PROJECT}")`);
    expect(profile).toContain('(deny file-read* file-write* (subpath "/etc"))');
    expect(profile).toContain(`(subpath "${HOME}/.ssh")`);
    expect(profile).not.toContain('(allow network*)');
  });
});

describe('confineSpawn', () => {
  const command = { file: 'bash', args: ['-c', 'echo ok'], cwd: PROJECT, env: { PATH: '/bin' } };

  it.each(['seatbelt', 'landlock', 'bwrap'] as const)('protects a future profile under %s', backend => {
    const profile = path.resolve(PROJECT, 'future-profile');
    const result = confineSpawn(command, {
      env: { [NATIVE_SANDBOX_ENV]: backend, CODEBUDDY_HOME: profile },
      capabilities: linuxCaps({ sandboxExecPath: '/usr/bin/sandbox-exec', bwrapPath: '/usr/bin/bwrap',
        bwrapUsable: true, landlockAbi: 7, pythonPath: '/usr/bin/python3' }),
      helperPath: '/fixture/helper.py',
      mkdirSync: () => undefined,
      existsSync: () => false,
      accessSync: () => { throw new Error('EACCES'); },
    });
    if (backend === 'seatbelt') {
      expect(result.ok && result.args[1]).toContain(`(deny file-read* file-write* (subpath "${profile.replaceAll('\\', '\\\\')}"))`);
    } else {
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/profile/i) });
    }
  });

  it('returns the original argv unchanged when the variable is absent (no host probe)', () => {
    const spawnSync = (): never => {
      throw new Error('must not probe when native sandbox is off');
    };
    const result = confineSpawn(command, { env: {}, spawnSync });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.backend).toBe('none');
    expect(result.file).toBe('bash');
    expect(result.args).toEqual(['-c', 'echo ok']);
    expect(result.env).toEqual({ PATH: '/bin' });
  });

  it('refuses the command when the variable is set and no backend can confine', () => {
    const result = confineSpawn(command, {
      env: { [NATIVE_SANDBOX_ENV]: 'true' },
      capabilities: linuxCaps(),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/CODEBUDDY_NATIVE_SANDBOX is set/);
    expect(result.error).toMatch(/was not executed/i);
  });

  it('refuses rather than falling back when bwrap is requested but unusable', () => {
    const result = confineSpawn(command, {
      env: { [NATIVE_SANDBOX_ENV]: 'bwrap' },
      capabilities: linuxCaps({
        bwrapPath: '/usr/bin/bwrap',
        bwrapUsable: false,
        bwrapUnusableReason: 'setting up uid map: Permission denied',
        landlockAbi: 7,
        pythonPath: '/usr/bin/python3',
        recommended: 'landlock',
        reason: 'landlock ABI 7',
      }),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/bubblewrap|bwrap/i);
    expect(result.error).toMatch(/was not executed/i);
  });

  it('wraps with bwrap argv when that backend is usable', () => {
    const result = confineSpawn(command, {
      env: { [NATIVE_SANDBOX_ENV]: 'bwrap' },
      capabilities: linuxCaps({
        bwrapPath: '/usr/bin/bwrap',
        bwrapUsable: true,
        bwrapUnusableReason: null,
        recommended: 'bwrap',
        reason: 'bwrap usable',
      }),
      existsSync: () => true,
      mkdirSync: () => undefined,
      // the runtime-socket probe runs bwrap: answer "no socket visible"
      spawnSync: (() => ({ status: 0, stdout: '', stderr: '', error: undefined })) as never,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.backend).toBe('bwrap');
    expect(result.file).toBe('/usr/bin/bwrap');
    expect(result.args[0]).toBe('--die-with-parent');
    expect(result.args).toContain('--unshare-net');
    expect(result.args.slice(-3)).toEqual(['bash', '-c', 'echo ok']);
    expect(result.env.TMPDIR).toBeDefined();
  });

  describe('when a masked file disappears during the setup', () => {
    const vanished = "bwrap: Can't mkdir parents for /repo/tmp/x/.codebuddy/credentials.json: Read-only file system";
    const run = (answers: Array<{ status: number; stdout?: string; stderr?: string; error?: Error }>) => {
      let calls = 0;
      const result = confineSpawn(command, {
        // A socket of its own per case: a clean probe is cached by policy.
        env: { [NATIVE_SANDBOX_ENV]: 'bwrap', XDG_RUNTIME_DIR: `/run/user/${Math.random().toString(36).slice(2)}` },
        capabilities: linuxCaps({
          bwrapPath: '/usr/bin/bwrap', bwrapUsable: true, bwrapUnusableReason: null, recommended: 'bwrap', reason: 'bwrap usable',
        }),
        existsSync: () => true,
        mkdirSync: () => undefined,
        spawnSync: (() => ({ stdout: '', stderr: '', ...answers[Math.min(calls++, answers.length - 1)] })) as never,
      });
      return { result, calls };
    };

    it('takes the inventory again and confines the command', () => {
      const { result, calls } = run([{ status: 1, stderr: vanished }, { status: 0 }]);
      expect(result).toMatchObject({ ok: true, backend: 'bwrap' });
      expect(calls).toBe(2);
    });

    it('still refuses after the last attempt', () => {
      const { result, calls } = run([{ status: 1, stderr: vanished }]);
      expect(result).toEqual({ ok: false, error: expect.stringContaining('The command was not executed') });
      expect(calls).toBe(3);
    });

    it.each([
      ['another bwrap failure', { status: 1, stderr: 'bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted' }, 'RTM_NEWADDR'],
      ['a probe that hangs', { status: 1, stderr: vanished, error: new Error('spawnSync ETIMEDOUT') }, 'ETIMEDOUT'],
      ['a visible runtime socket', { status: 0, stdout: '/var/run/docker.sock' }, 'docker.sock'],
    ])('does not retry %s', (_name, answer, message) => {
      const { result, calls } = run([answer, { status: 0 }]);
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining(message) });
      expect(calls).toBe(1);
    });
  });

  it('wraps with the Landlock helper when bwrap is unusable but Landlock is present', () => {
    const helper = '/repo/src/security/landlock-confine.py';
    const result = confineSpawn(command, {
      env: { [NATIVE_SANDBOX_ENV]: 'true' },
      capabilities: linuxCaps({
        bwrapPath: '/usr/bin/bwrap',
        bwrapUsable: false,
        bwrapUnusableReason: 'loopback: Failed RTM_NEWADDR',
        landlockAbi: 7,
        pythonPath: '/usr/bin/python3',
        recommended: 'landlock',
        reason: 'landlock ABI 7',
      }),
      helperPath: helper,
      existsSync: () => true,
      mkdirSync: () => undefined,
      // no runtime socket is writable by this (mock) user
      accessSync: () => { throw new Error('EACCES'); },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.backend).toBe('landlock');
    expect(result.file).toBe('/usr/bin/python3');
    expect(result.args[0]).toBe(helper);
    expect(result.args).toContain('--project');
    // confineSpawn resolves cwd before building the pure argv, on every host.
    expect(result.args).toContain(path.resolve(PROJECT));
    expect(result.args.slice(-3)).toEqual(['bash', '-c', 'echo ok']);
  });
});

describe('formatDoctorLine', () => {
  it('states why a backend is unavailable', () => {
    const line = formatDoctorLine(
      linuxCaps({
        bwrapPath: '/usr/bin/bwrap',
        bwrapUsable: false,
        bwrapUnusableReason: 'setting up uid map: Permission denied',
        landlockAbi: 7,
        pythonPath: '/usr/bin/python3',
        recommended: 'landlock',
        reason: 'Landlock ABI 7 usable; bubblewrap present but cannot create a user namespace',
      }),
    );
    expect(line).toMatch(/landlock/i);
    expect(line).toMatch(/bubblewrap/i);
    expect(line).toMatch(/user namespace|uid map/i);
  });
});

it.each([
  ['bwrap', false], ['landlock', false], ['bwrap', true], ['landlock', true],
] as const)('isolates an existing profile under %s, additional writable root = %s', (backend, extra) => {
  const root = path.resolve(extra ? '/work/another-project' : PROJECT);
  const profile = path.join(root, 'profile');
  setNativeSandboxAdditionalPaths(extra ? [root] : []);
  try {
    const result = confineSpawn({ file: 'bash', args: ['-c', 'true'], cwd: PROJECT, env: {} }, {
      env: { [NATIVE_SANDBOX_ENV]: backend, CODEBUDDY_HOME: profile },
      capabilities: linuxCaps({ bwrapPath: '/usr/bin/bwrap', bwrapUsable: true, landlockAbi: 7, pythonPath: '/usr/bin/python3' }),
      helperPath: '/fixture/helper.py',
      mkdirSync: () => undefined,
      existsSync: target => target === root || target === profile,
      isDirectory: () => true,
      realpathSync: target => target,
      accessSync: () => { throw new Error('EACCES'); },
    });
    if (backend === 'landlock') {
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/profile/i) });
    } else {
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.args).toContain(root);
        expect(result.args.slice(result.args.indexOf(profile) - 1, result.args.indexOf(profile) + 1)).toEqual(['--tmpfs', profile]);
      }
    }
  } finally { setNativeSandboxAdditionalPaths([]); }
});

it('compares a native workspace alias with the same expanded profile under Landlock', () => {
  const root = makeTmpDir('native-spelling-');
  const short = path.join(root, 'WORKSP~1');
  const long = path.join(root, 'expanded workspace');
  const profile = path.join(long, 'profile');
  mkdirSync(short);
  mkdirSync(profile, { recursive: true });
  const native = realpathSync.native;
  const resolve = vi.spyOn(realpathSync, 'native').mockImplementation(target => native(String(target) === short ? long : target));
  try {
    const result = confineSpawn({ file: 'bash', args: ['-c', 'true'], cwd: short, env: {} }, {
      env: { [NATIVE_SANDBOX_ENV]: 'landlock', CODEBUDDY_HOME: profile },
      capabilities: linuxCaps({ landlockAbi: 7, pythonPath: '/usr/bin/python3' }),
      helperPath: '/fixture/helper.py',
      mkdirSync: () => undefined,
      existsSync: target => target === profile,
      accessSync: () => { throw new Error('EACCES'); },
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/profile/i) });
  } finally { resolve.mockRestore(); removeTmpDir(root); }
});

it.each(['bwrap', 'seatbelt'])('only applies outermost hides across profile, home, files and runtime directories under %s', backend => {
  const project = path.resolve(PROJECT);
  const home = path.resolve(HOME);
  const docker = path.join(home, '.docker');
  const file = path.join(docker, 'config.json');
  const sibling = path.join(home, '.netrc');
  const runtime = path.join(project, 'session');
  const profile = path.join(runtime, 'profile');
  const result = confineSpawn({ file: 'sh', args: ['-c', 'true'], cwd: project, env: {} }, {
    env: { [NATIVE_SANDBOX_ENV]: backend, CODEBUDDY_HOME: profile, XDG_RUNTIME_DIR: runtime },
    capabilities: linuxCaps({ sandboxExecPath: '/usr/bin/sandbox-exec', bwrapPath: '/usr/bin/bwrap', bwrapUsable: true }),
    mkdirSync: () => undefined, homedir: () => home,
    existsSync: target => [docker, file, sibling, runtime, profile].includes(target),
    isDirectory: target => target !== file && target !== sibling,
    realpathSync: target => target,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  if (backend === 'seatbelt') {
    const rule = (dir: string) => '(deny file-read* file-write* (subpath "' + dir.replaceAll('\\', '\\\\') + '"))';
    expect(result.args[1]).toContain(rule(runtime));
    expect(result.args[1]).not.toContain(rule(profile));
    return;
  }
  for (const dir of [docker, runtime]) {
    expect(result.args.slice(result.args.indexOf(dir) - 1, result.args.indexOf(dir) + 3)).toEqual(['--tmpfs', dir, '--remount-ro', dir]);
  }
  expect(result.args).not.toContain(file);
  expect(result.args).not.toContain(profile);
  expect(result.args.slice(result.args.indexOf(sibling) - 2, result.args.indexOf(sibling) + 1)).toEqual(['--ro-bind', '/dev/null', sibling]);
});

it('declines Landlock when a granted tree needs a private mount', () => {
  const root = makeTmpDir('native-mask-');
  try {
    const closed = path.join(root, 'vault.key');
    mkdirSync(closed);
    expect.soft(() => buildLandlockArgv(policy({ projectRoot: root, hidePaths: [closed] }), ['pwd'], '/fixture/helper.py'))
      .toThrow(/Landlock.*mask/i);
    const result = confineSpawn({ file: 'pwd', args: [], cwd: root, env: {} }, {
      env: { [NATIVE_SANDBOX_ENV]: 'landlock' }, helperPath: '/fixture/helper.py',
      capabilities: linuxCaps({ landlockAbi: 7, pythonPath: '/usr/bin/python3' }),
      accessSync: () => { throw new Error('EACCES'); },
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/Landlock.*mask/i) });
  } finally { removeTmpDir(root); }
});
