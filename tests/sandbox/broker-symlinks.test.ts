import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { OSSandbox } from '../../src/sandbox/os-sandbox.js';
import { requireLinuxSandbox } from '../helpers/sandbox-availability.js';

const supported = process.platform === 'linux' && process.arch === 'x64';

describe.each(['bubblewrap', 'landlock', 'courtier direct'] as const)('liens finaux avec %s', (backend) => {
  it.skipIf(!supported)('refuse les créations via un lien, y compris en chaîne, et conserve les ouvertures ordinaires', async context => {
    if (backend !== 'courtier direct') requireLinuxSandbox(context, backend);
    await fs.mkdir(path.resolve('_qa'), { recursive: true });
    const root = await fs.mkdtemp(path.resolve('_qa/broker-symlinks-'));
    try {
      await fs.writeFile(path.join(root, 'probe.py'), `
import ctypes, errno, os
libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
class How(ctypes.Structure):
    _fields_ = [('flags', ctypes.c_uint64), ('mode', ctypes.c_uint64), ('resolve', ctypes.c_uint64)]
def call(kind, name, create=True):
    flags = os.O_WRONLY | os.O_CREAT if create else os.O_RDONLY
    name = ctypes.c_char_p(os.fsencode(name))
    ctypes.set_errno(0)
    if kind == 'open':
        fd = libc.syscall(2, name, flags, 0o600)
    elif kind == 'creat':
        fd = libc.syscall(85, name, 0o600)
    elif kind == 'openat':
        fd = libc.syscall(257, -100, name, flags, 0o600)
    else:
        how = How(flags, 0o600 if create else 0, 0)
        fd = libc.syscall(437, -100, name, ctypes.byref(how), ctypes.sizeof(how))
    error = ctypes.get_errno()
    if fd >= 0:
        os.close(fd)
    return fd, error
checked = 0
for kind in ('open', 'openat', 'creat', 'openat2'):
    for protected in ('.codebuddy', '.ssh', '.gnupg', '.aws', '.agents'):
        for variant in ('relative', 'absolute', 'chain', 'parent'):
            folder = f'{kind}-{protected}-{variant}'
            os.mkdir(folder)
            target = os.path.join(folder, protected)
            alias = os.path.join(folder, 'alias')
            os.symlink(os.path.abspath(target) if variant == 'absolute' else protected, alias)
            if variant == 'chain':
                os.symlink('alias', os.path.join(folder, 'chain'))
                alias = os.path.join(folder, 'chain')
            if variant == 'parent':
                os.symlink(folder, folder + '-parent')
                alias = folder + '-parent/alias'
            fd, error = call(kind, alias)
            assert fd < 0 and error in (errno.ELOOP, errno.EACCES), (kind, variant, protected, fd, error)
            assert not os.path.lexists(target), target
            checked += 1
    fd, error = call(kind, kind + '-normal')
    assert fd >= 0 and error == 0, (kind, 'normal', fd, error)
# The conservative creation policy also rejects a benign final symlink.
# Reads and writes without O_CREAT keep their existing kernel semantics.
with open('existing', 'w') as handle:
    handle.write('ordinary')
os.symlink('existing', 'benign')
for kind in ('open', 'openat', 'creat', 'openat2'):
    fd, error = call(kind, 'benign')
    assert fd < 0 and error in (errno.ELOOP, errno.EACCES), (kind, 'benign', fd, error)
for kind in ('open', 'openat', 'openat2'):
    fd, error = call(kind, 'benign', False)
    assert fd >= 0 and error == 0, (kind, 'read', fd, error)
assert open('existing').read() == 'ordinary'
os.mkdir('directory')
os.symlink('directory', 'parent')
with open('parent/allowed', 'w') as handle:
    handle.write('parent-ok')
print(f'{checked} créations protégées refusées; fichiers et lectures ordinaires conservés')
`);
      const result = backend === 'courtier direct' ? await promisify(execFile)('/usr/bin/python3', [
        '-I', path.resolve('src/sandbox/protected-create-broker.py'),
        '.git,.codebuddy,.ssh,.gnupg,.aws,.agents', '/usr/bin/python3', '-I', 'probe.py',
      ], { cwd: root, timeout: 20_000 }).then(
        ({ stdout, stderr }) => ({ stdout, stderr, exitCode: 0, backend, sandboxed: false }),
        (error: { stdout: string; stderr: string; code: number }) => ({
          stdout: error.stdout, stderr: error.stderr, exitCode: error.code, backend, sandboxed: false,
        }),
      ) : await new OSSandbox({
        backend,
        mode: 'workspace-write',
        workDir: root,
        readWritePaths: [root],
        readOnlyPaths: ['/usr', '/bin', '/lib', '/lib64'],
        allowNetwork: false,
        timeout: 20_000,
      }).execShell('python3 -I probe.py');
      expect({ exit: result.exitCode, err: result.stderr, backend: result.backend, sandboxed: result.sandboxed }).toEqual({
        exit: 0, err: '', backend, sandboxed: backend !== 'courtier direct',
      });
      expect(result.stdout).toContain('80 créations protégées refusées');
      expect(await fs.readFile(path.join(root, 'existing'), 'utf8')).toBe('ordinary');
      expect(await fs.readFile(path.join(root, 'directory/allowed'), 'utf8')).toBe('parent-ok');
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        expect((await fs.readdir(path.join(root, entry.name))).filter((name) =>
          ['.codebuddy', '.ssh', '.gnupg', '.aws', '.agents'].includes(name)), entry.name).toEqual([]);
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});

it.skipIf(!supported)('refuse aussi un lien substitué entre le contrôle et le rejeu de chaque ouverture', async () => {
  await fs.mkdir(path.resolve('_qa'), { recursive: true });
  const root = await fs.mkdtemp(path.resolve('_qa/broker-swap-'));
  try {
    // Classify against an ordinary path, then replace it before the actual
    // kernel open. This schedules the TOCTOU deterministically, without sleep.
    const { stdout } = await promisify(execFile)('/usr/bin/python3', ['-I', '-B', '-c', `
import ctypes, errno, importlib.util, os, sys
spec = importlib.util.spec_from_file_location('broker', sys.argv[1])
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)
for nr in (broker.SYS_OPEN, broker.SYS_OPENAT, broker.SYS_CREAT, broker.SYS_OPENAT2):
    alias = ctypes.create_string_buffer(b'alias')
    ptr = ctypes.addressof(alias)
    flags = os.O_CREAT | os.O_WRONLY
    how = ctypes.create_string_buffer(__import__('struct').pack('=QQQ', flags, 0o600, 0))
    args = {
        broker.SYS_OPEN: [ptr, flags, 0o600, 0, 0],
        broker.SYS_OPENAT: [-100, ptr, flags, 0o600, 0],
        broker.SYS_CREAT: [ptr, 0o600, 0, 0, 0],
        broker.SYS_OPENAT2: [-100, ptr, ctypes.addressof(how), 24, 0],
    }[nr]
    note = dict(pid=os.getpid(), nr=nr, **{f'a{i}': value for i, value in enumerate(args)})
    action = broker.classify(note, {b'.ssh'})
    os.symlink('.ssh', 'alias')
    if action[0] == 'open':
        fd, error = broker.emulate(action[1], action[2])
    else:
        assert action[0] == 'openat2', action
        fd, error = broker.replay_openat2(os.getpid(), *action[1:5])
    if fd >= 0:
        os.close(fd)
    assert fd < 0 and error == errno.ELOOP, (nr, fd, error)
    assert not os.path.lexists('.ssh')
    os.unlink('alias')
print('4 substitutions refusées par le noyau')
`, path.resolve('src/sandbox/protected-create-broker.py')], { cwd: root, timeout: 10_000 });
    expect(stdout).toBe('4 substitutions refusées par le noyau\n');
    expect(await fs.readdir(root)).toEqual([]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
