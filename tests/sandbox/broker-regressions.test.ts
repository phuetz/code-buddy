import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';
import { OSSandbox, protectedCreateBrokerSupported } from '../../src/sandbox/os-sandbox.js';
import { requireLinuxSandbox } from '../helpers/sandbox-availability.js';

function sandboxConfig(root: string, backend: 'bubblewrap' | 'landlock') {
  return {
    backend,
    mode: 'workspace-write' as const,
    workDir: root,
    readWritePaths: [root],
    readOnlyPaths: ['/usr', '/bin', '/lib', '/lib64'],
    allowNetwork: false,
    timeout: 20_000,
  };
}

async function freshRoot(prefix: string): Promise<string> {
  const parent = path.resolve('_qa');
  await fs.mkdir(parent, { recursive: true });
  return fs.mkdtemp(path.join(parent, prefix));
}

const linux = process.platform === 'linux';

it('le courtier seccomp ne s’arme que sur linux x64', () => {
  expect(protectedCreateBrokerSupported('linux', 'x64')).toBe(true);
  expect(protectedCreateBrokerSupported('linux', 'arm64')).toBe(false);
  expect(protectedCreateBrokerSupported('linux', 'ia32')).toBe(false);
  expect(protectedCreateBrokerSupported('win32', 'x64')).toBe(false);
  expect(protectedCreateBrokerSupported('darwin', 'arm64')).toBe(false);
});

it.skipIf(!linux)(
  'git init crée un .git absent, et un .git déjà masqué reste en lecture seule',
  async context => {
    requireLinuxSandbox(context);
    const root = await freshRoot('broker-git-');
    try {
      const created = await new OSSandbox(sandboxConfig(root, 'bubblewrap')).execShell(
        'git init -q && test -f .git/HEAD && mkdir proj && cd proj && git init -q && test -f .git/HEAD',
      );
      const head = await fs.readFile(path.join(root, '.git', 'HEAD'), 'utf8').catch(() => '');
      const nested = await fs.readFile(path.join(root, 'proj', '.git', 'HEAD'), 'utf8').catch(() => '');
      expect({
        exit: created.exitCode,
        err: created.stderr,
        sandboxed: created.sandboxed,
        head: head.trim(),
        nested: nested.trim(),
      }).toEqual({
        exit: 0,
        err: '',
        sandboxed: true,
        head: 'ref: refs/heads/master',
        nested: 'ref: refs/heads/master',
      });

      const masked = path.join(root, 'masked');
      await fs.mkdir(path.join(masked, '.git'), { recursive: true });
      await fs.writeFile(path.join(masked, '.git', 'config'), 'ORIGINAL\n');
      const denied = await new OSSandbox(sandboxConfig(masked, 'bubblewrap')).execShell(
        'echo X > .git/config; echo X > .git/new-file',
      );
      expect(await fs.readFile(path.join(masked, '.git', 'config'), 'utf8')).toBe('ORIGINAL\n');
      await expect(fs.access(path.join(masked, '.git', 'new-file'))).rejects.toThrow();
      expect(denied.sandboxed, denied.stderr).toBe(true);
      expect(denied.exitCode, denied.stderr).not.toBe(0);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(!linux)(
  'umask 077 du processus sandboxé s’applique aux fichiers créés',
  async context => {
    requireLinuxSandbox(context);
    const root = await freshRoot('broker-umask-');
    try {
      const result = await new OSSandbox(sandboxConfig(root, 'bubblewrap')).execShell(
        'umask 077; echo secret > secret.txt; stat -c %a secret.txt',
      );
      expect(result.exitCode, result.stderr).toBe(0);
      const mode = (await fs.stat(path.join(root, 'secret.txt'))).mode & 0o777;
      expect({
        exit: result.exitCode,
        out: result.stdout,
        err: result.stderr,
        mode,
      }).toEqual({
        exit: 0,
        out: '600\n',
        err: '',
        mode: 0o600,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(!linux)(
  'openat2 RESOLVE_BENEATH ouvre et crée un chemin relatif',
  async context => {
    requireLinuxSandbox(context);
    const root = await freshRoot('broker-openat2-');
    const probe = path.join(root, 'openat2-probe.py');
    await fs.writeFile(
      probe,
      [
        'import ctypes, os',
        'SYS_OPENAT2 = 437',
        'RESOLVE_BENEATH = 0x08',
        'class How(ctypes.Structure):',
        '    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]',
        'libc = ctypes.CDLL(None, use_errno=True)',
        'libc.syscall.restype = ctypes.c_long',
        'def call(flags, mode, name):',
        '    how = How(flags, mode, RESOLVE_BENEATH)',
        '    ctypes.set_errno(0)',
        '    fd = libc.syscall(ctypes.c_long(SYS_OPENAT2), ctypes.c_int(-100), ctypes.c_char_p(name), ctypes.byref(how), ctypes.c_size_t(ctypes.sizeof(how)))',
        '    err = ctypes.get_errno()',
        '    if fd >= 0:',
        '        os.close(fd)',
        '    kind = "ok" if fd >= 0 and err == 0 else ("missing" if fd < 0 and err == 2 else "fail")',
        '    print(f"{name.decode()}={kind} errno={int(err)}")',
        'call(os.O_RDONLY, 0, b"normal.txt")',
        'call(os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o644, b"created.txt")',
        'call(os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o644, b".ssh/new")',
        '',
      ].join('\n'),
    );
    try {
      const result = await new OSSandbox(sandboxConfig(root, 'bubblewrap')).execShell(
        'echo hello > normal.txt; python3 -I openat2-probe.py',
      );
      const created = await fs.access(path.join(root, 'created.txt')).then(() => true, () => false);
      const ssh = await fs.access(path.join(root, '.ssh')).then(() => true, () => false);
      expect({
        exit: result.exitCode,
        out: result.stdout,
        err: result.stderr,
        created,
        ssh,
      }).toEqual({
        exit: 0,
        out: 'normal.txt=ok errno=0\ncreated.txt=ok errno=0\n.ssh/new=missing errno=2\n',
        err: '',
        created: true,
        ssh: false,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it.skipIf(!linux)(
  'landlock refuse .codebuddy absent et laisse passer un fichier ordinaire',
  async context => {
    requireLinuxSandbox(context, 'landlock');
    const root = await freshRoot('broker-landlock-');
    try {
      const result = await new OSSandbox(sandboxConfig(root, 'landlock')).execShell(
        'echo normal-ok > normal.txt; mkdir -p .codebuddy && echo marker > .codebuddy/probe; mkdir -p sub/.ssh',
      );
      const normal = await fs.readFile(path.join(root, 'normal.txt'), 'utf8').catch(() => '');
      const codebuddy = await fs.access(path.join(root, '.codebuddy')).then(() => true, () => false);
      const nestedSsh = await fs.access(path.join(root, 'sub', '.ssh')).then(() => true, () => false);
      expect({
        backend: result.backend,
        sandboxed: result.sandboxed,
        normal,
        codebuddy,
        nestedSsh,
        noise: /bwrap:|Traceback|broker unavailable/.test(result.stderr),
      }).toEqual({
        backend: 'landlock',
        sandboxed: true,
        normal: 'normal-ok\n',
        codebuddy: false,
        nestedSsh: false,
        noise: false,
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30_000,
);

it('le script de build copie le courtier à côté du module compilé', () => {
  const pkg = JSON.parse(execFileSync('node', ['-e', 'process.stdout.write(require("fs").readFileSync("package.json","utf8"))'], {
    cwd: path.resolve('.'),
    encoding: 'utf8',
  }));
  expect(pkg.scripts.build).toContain('scripts/copy-sandbox-broker.mjs');
  expect(pkg.scripts['build:bun']).toContain('scripts/copy-sandbox-broker.mjs');
});
