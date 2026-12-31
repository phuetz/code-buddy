/**
 * Docker Sandbox Tests
 *
 * Tests WITHOUT actually running Docker - all child_process calls are mocked.
 */

import fs, { mkdirSync } from 'node:fs';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { EventEmitter } from 'events';
import * as path from 'path';

// Hoist mock variables so they're available inside vi.mock factories
const { mockExecSync, mockSpawn, mockSpawnSync } = vi.hoisted(() => ({
  mockExecSync: vi.fn(),
  mockSpawn: vi.fn(),
  mockSpawnSync: vi.fn().mockReturnValue({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }),
}));

vi.mock('child_process', () => ({
  execFile: (_cmd: string, _args: string[], _options: unknown, callback: (err: Error, out: string, errText: string) => void) =>
    callback(new Error('offline'), '', 'offline'),
  execSync: mockExecSync,
  spawn: mockSpawn,
  spawnSync: mockSpawnSync,
}));

import { projectMetadataReadOnlyPaths } from '../../src/sandbox/os-sandbox.js';
import { DockerSandbox } from '../../src/sandbox/docker-sandbox.js';

/**
 * Create a mock ChildProcess with stdout/stderr event emitters.
 */
function createMockProcess() {
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const stdin = { write: vi.fn(), end: vi.fn() };
  const proc = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
    stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
    kill: ReturnType<typeof vi.fn>;
  };
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.stdin = stdin;
  proc.kill = vi.fn();
  return proc;
}

describe('DockerSandbox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('constructor', () => {
    it('should apply default config when no config provided', () => {
      const sandbox = new DockerSandbox();
      expect(sandbox).toBeDefined();
      expect(sandbox.getActive()).toEqual([]);
    });

    it('should merge partial config with defaults', () => {
      const sandbox = new DockerSandbox({ image: 'alpine:latest', timeout: 5000 });
      expect(sandbox).toBeDefined();
    });
  });

  describe('isAvailable', () => {
    it('should return true when docker is available', () => {
      mockExecSync.mockReturnValue(Buffer.from('linux\n'));
      expect(DockerSandbox.isAvailable()).toBe(true);
      expect(mockExecSync).toHaveBeenCalledWith('docker info --format {{.OSType}}', expect.objectContaining({ stdio: 'pipe' }));
    });

    it('should return false when the daemon runs Windows containers (Linux-only sandbox flags)', () => {
      mockExecSync.mockReturnValue(Buffer.from('windows\r\n'));
      expect(DockerSandbox.isAvailable()).toBe(false);
    });

    it('should keep an empty format answer as available (historical behaviour)', () => {
      mockExecSync.mockReturnValue(Buffer.from(''));
      expect(DockerSandbox.isAvailable()).toBe(true);
    });

    it('should fall back to `docker info` when the format probe is unsupported (podman shim)', () => {
      mockExecSync.mockImplementation(function(command: string) {
        if (command.includes('--format')) throw new Error("can't evaluate field OSType");
        return Buffer.from('');
      });
      expect(DockerSandbox.isAvailable()).toBe(true);
      expect(mockExecSync).toHaveBeenCalledWith('docker info', expect.objectContaining({ stdio: 'pipe' }));
    });

    it('should return false when docker is not found', () => {
      mockExecSync.mockImplementation(function() { throw new Error('command not found'); });
      expect(DockerSandbox.isAvailable()).toBe(false);
    });
  });

  describe('hasLocalImage', () => {
    it('checks a local image without invoking a shell', () => {
      mockSpawnSync.mockReturnValue({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') });
      expect(DockerSandbox.hasLocalImage('codebuddy-workspace-sandbox:1')).toBe(true);
      expect(mockSpawnSync).toHaveBeenCalledWith(
        'docker',
        ['image', 'inspect', 'codebuddy-workspace-sandbox:1'],
        expect.objectContaining({ stdio: 'ignore' }),
      );
    });

    it('rejects malformed or missing images', () => {
      expect(DockerSandbox.hasLocalImage('bad\nimage')).toBe(false);
      mockSpawnSync.mockReturnValue({ status: 1, stdout: Buffer.from(''), stderr: Buffer.from('') });
      expect(DockerSandbox.hasLocalImage('missing:latest')).toBe(false);
    });
  });

  describe('execute', () => {
    it.each([0, -1, 1.5, NaN, Infinity])('rejects an invalid capture budget before buffered spawn: %s', async (maxOutputSize) => {
      const sandbox = new DockerSandbox({ maxOutputSize });
      await expect(sandbox.execute('echo output')).rejects.toThrow('positive integer');
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(sandbox.getActive()).toEqual([]);
    });
    it('keeps the selected shell and one literal command in the container', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const sandbox = new DockerSandbox({ shell: { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' } });
      const promise = sandbox.execute('echo two words');
      proc.emit('close', 0);
      await promise;
      expect(mockSpawn.mock.calls[0]![1].slice(-3)).toEqual(['bash', '-c', 'echo two words']);
    });

    it('should build correct docker command args', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({
        image: 'node:22-slim',
        memoryLimit: '512m',
        cpuLimit: '1.0',
        networkEnabled: false,
        readOnly: false,
      });

      const promise = sandbox.execute('echo hello');

      // Simulate successful execution
      proc.stdout.emit('data', Buffer.from('hello\n'));
      proc.emit('close', 0);

      const result = await promise;

      expect(mockSpawn).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining([
          'run', '--rm',
          '--label', 'codebuddy-sandbox=true',
          '--cap-drop', 'ALL',
          '--security-opt', 'no-new-privileges:true',
          '-m', '512m',
          '--cpus', '1.0',
          '--network', 'none',
          '--',
          'node:22-slim', 'sh', '-c', 'echo hello',
        ]),
        expect.anything(),
      );

      expect(result.success).toBe(true);
      expect(result.output).toBe('hello\n');
      expect(result.exitCode).toBe(0);
      expect(result.containerId).toMatch(/^codebuddy-sandbox-/);
    });

    it('should add --read-only when readOnly is true', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ readOnly: true });
      const promise = sandbox.execute('ls');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).toContain('--read-only');
    });

    it('should not add --network none when networkEnabled is true', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ networkEnabled: true });
      const promise = sandbox.execute('curl example.com');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).not.toContain('--network');
    });

    it('should add workspace mount when specified', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ workspaceMount: '/home/user/project' });
      const promise = sandbox.execute('npm test');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).toContain('-v');
      // The host side is path.resolve()d (drive letter + backslashes on Windows).
      expect(args).toContain(`${path.resolve('/home/user/project')}:/workspace:ro`);
      expect(args).toContain('-w');
      expect(args).toContain('/workspace');
    });

    it('masks private files inside the read-only workspace', async () => {
      const root = makeTmpDir('docker-files-');
      vi.stubEnv('CODEBUDDY_HOME', path.dirname(root));
      try {
        mkdirSync(path.join(root, 'sub'));
        const names = ['mcp-tokens.json', '.git-credentials', 'id_ed25519'];
        for (const name of [...names, '.env', 'settings.json']) fs.writeFileSync(path.join(root, 'sub', name), 'fixture');
        const proc = createMockProcess();
        mockSpawn.mockReturnValue(proc);
        const promise = new DockerSandbox({ workspaceMount: root }).execute('true');
        proc.emit('close', 0);
        await promise;
        const args = mockSpawn.mock.calls[0][1] as string[];
        for (const name of names) expect(args).toContain(`type=bind,source=/dev/null,target=/workspace/sub/${name},readonly`);
        expect(args.join(' ')).not.toMatch(/sub\/(?:\.env|settings.json)/);
      } finally { vi.unstubAllEnvs(); removeTmpDir(root); }
    });

    it('hides the configured profile including credentials behind an empty read-only mount', async () => {
      const root = makeTmpDir('docker-profile-');
      const profile = path.join(root, 'nested', 'profile');
      mkdirSync(path.join(profile, 'child'), { recursive: true });
      vi.stubEnv('CODEBUDDY_HOME', profile);
      try {
        const proc = createMockProcess();
        mockSpawn.mockReturnValue(proc);
        const sandbox = new DockerSandbox({ workspaceMount: root, workspaceReadOnly: ['nested/profile', 'nested/profile/child'] });
        const promise = sandbox.execute('true');
        proc.emit('close', 0);
        await promise;
        const args = mockSpawn.mock.calls[0][1] as string[];
        expect(args).toContain(`${root}:/workspace:ro`);
        expect(args).not.toContain(`${profile}:/workspace/nested/profile:ro`);
        expect(args.join(' ')).not.toContain(':/workspace/nested/profile/child:ro');
        expect(args).toContain('/workspace/nested/profile:ro,nosuid,nodev,noexec');
      } finally { vi.unstubAllEnvs(); removeTmpDir(root); }
    });

    it('should expose explicitly declared dependency mounts as read-only', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({
        readOnlyMounts: [{ source: process.cwd(), target: '/readonly/dependencies' }],
      });
      const promise = sandbox.execute('node --version');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).toContain('--mount');
      expect(args).toContain(
        `type=bind,source=${path.resolve(process.cwd())},target=/readonly/dependencies,readonly`,
      );
    });

    it('should expose declared cache points as ephemeral tmpfs mounts', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ tmpfsMounts: ['/workspace/.cache'] });
      const promise = sandbox.execute('true');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).toContain('--tmpfs');
      // Windows has no host uid to align the tmpfs with, so no uid/gid option is
      // emitted there; the container destination stays POSIX on every host.
      const hostOwned =
        process.platform !== 'win32' &&
        typeof process.getuid === 'function' &&
        typeof process.getgid === 'function';
      expect(args).toContain(
        hostOwned
          ? `/workspace/.cache:rw,nosuid,nodev,size=64m,uid=${process.getuid!()},gid=${process.getgid!()}`
          : '/workspace/.cache:rw,nosuid,nodev,size=64m',
      );
    });

    it('omits tmpfs ownership on a host without uid/gid (Windows contract)', async () => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' });
      const hostGetuid = process.getuid;
      const hostGetgid = process.getgid;
      delete (process as { getuid?: unknown }).getuid;
      delete (process as { getgid?: unknown }).getgid;
      try {
        const proc = createMockProcess();
        mockSpawn.mockReturnValue(proc);

        const sandbox = new DockerSandbox({ tmpfsMounts: ['/workspace/.cache'] });
        const promise = sandbox.execute('true');

        proc.emit('close', 0);
        await promise;

        const args = mockSpawn.mock.calls[0][1] as string[];
        expect(args).toContain('/workspace/.cache:rw,nosuid,nodev,size=64m');
        // A container destination is POSIX whatever the host separator is.
        expect(args.some((arg) => arg.includes('\\workspace'))).toBe(false);
      } finally {
        Object.defineProperty(process, 'platform', descriptor);
        if (hostGetuid) process.getuid = hostGetuid;
        if (hostGetgid) process.getgid = hostGetgid;
      }
    });

    it('can preserve the host workspace path for compatible tool output', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({
        workspaceMount: '/home/user/project',
        preserveWorkspacePath: true,
      });
      const promise = sandbox.execute('pwd');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      if (process.platform === 'win32') {
        expect(args).toContain(`${path.resolve('/home/user/project')}:/workspace:ro`);
      } else {
        expect(args).toContain('/home/user/project:/home/user/project:ro');
        expect(args).toContain('/home/user/project');
      }
    });

    it('passes validated environment entries and ignores invalid keys', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({
        environment: { HOME: '/tmp/home', 'BAD-KEY': 'ignored' },
      });
      const promise = sandbox.execute('env');

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).toContain('HOME=/tmp/home');
      expect(args).not.toContain('BAD-KEY=ignored');
    });

    it('should handle timeout by killing container', async () => {
      vi.useFakeTimers();
      try {
        const proc = createMockProcess();
        mockSpawn.mockReturnValue(proc);

        const sandbox = new DockerSandbox({ timeout: 100 });
        const promise = sandbox.execute('sleep 999');

        vi.advanceTimersByTime(101);
        expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
        proc.emit('close', 137);
        await vi.advanceTimersByTimeAsync(2000);

        const result = await promise;
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/timed out/i);
      } finally {
        vi.useRealTimers();
      }
    });

    it('should preserve abort semantics with bounded capture enabled', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const controller = new AbortController();

      const sandbox = new DockerSandbox({ maxOutputSize: 100 });
      const promise = sandbox.execute('sleep 999', { signal: controller.signal });
      proc.stdout.emit('data', Buffer.from('partial output'));
      controller.abort();
      expect(proc.kill).toHaveBeenCalledWith('SIGKILL');
      proc.emit('close', 143);

      await expect(promise).resolves.toMatchObject({
        success: false,
        output: 'partial output',
        error: 'Command aborted by user',
        exitCode: 130,
      });
    });

    it('should handle spawn errors', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox();
      const promise = sandbox.execute('echo test');

      proc.emit('error', new Error('spawn ENOENT'));

      const result = await promise;

      expect(result.success).toBe(false);
      expect(result.error).toBe('spawn ENOENT');
      expect(result.exitCode).toBe(1);
    });

    it('should capture stderr as error', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox();
      const promise = sandbox.execute('bad-command');

      proc.stderr.emit('data', Buffer.from('command not found'));
      proc.emit('close', 127);

      const result = await promise;

      expect(result.success).toBe(false);
      expect(result.error).toBe('command not found');
      expect(result.exitCode).toBe(127);
    });

    it('should capture stdout independently from process success', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox();
      const promise = sandbox.execute('echo output');
      proc.stdout.emit('data', Buffer.from('output'));
      proc.emit('close', 0);

      await expect(promise).resolves.toMatchObject({
        success: true,
        output: 'output',
        exitCode: 0,
      });
    });

    it('should bound captured output while preserving useful stderr', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ maxOutputSize: 100 });
      const promise = sandbox.execute('cat large-file');
      proc.stdout.emit('data', Buffer.from('head-' + 'x'.repeat(200) + '-tail'));
      proc.stderr.emit('data', Buffer.from('warning: truncated fixture'));
      proc.emit('close', 0);

      const result = await promise;
      expect(Buffer.byteLength(result.output, 'utf8')).toBeLessThanOrEqual(100);
      expect(result.output).toContain('bytes omitted');
      expect(result.error).toBe('warning: truncated fixture');
    });

    it('should allow per-call config overrides', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ image: 'node:22-slim' });
      const promise = sandbox.execute('python3 --version', { image: 'python:3.12-slim' });

      proc.emit('close', 0);
      await promise;

      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args).toContain('python:3.12-slim');
      expect(args).not.toContain('node:22-slim');
    });

    it('should execute an empty command without changing its argument', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox();
      const promise = sandbox.execute('');
      proc.emit('close', 0);

      const result = await promise;
      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args.slice(-3)).toEqual(['sh', '-c', '']);
      expect(result.success).toBe(true);
    });

    it('should preserve special characters as one container command argument', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const command = 'echo "hello $USER"';
      const sandbox = new DockerSandbox();
      const promise = sandbox.execute(command);
      proc.stdout.emit('data', Buffer.from('hello user'));
      proc.emit('close', 0);

      const result = await promise;
      const args = mockSpawn.mock.calls[0][1] as string[];
      expect(args.at(-1)).toBe(command);
      expect(result.output).toBe('hello user');
    });

    it('should treat a null process exit code as failure', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox();
      const promise = sandbox.execute('echo test');
      proc.emit('close', null);

      await expect(promise).resolves.toMatchObject({ success: false, exitCode: 1 });
    });

    it('should keep concurrent command output isolated', async () => {
      const firstProcess = createMockProcess();
      const secondProcess = createMockProcess();
      mockSpawn.mockReturnValueOnce(firstProcess).mockReturnValueOnce(secondProcess);

      const sandbox = new DockerSandbox();
      const first = sandbox.execute('echo first');
      const second = sandbox.execute('echo second');

      firstProcess.stdout.emit('data', Buffer.from('first'));
      secondProcess.stdout.emit('data', Buffer.from('second'));
      secondProcess.emit('close', 0);
      firstProcess.emit('close', 0);

      await expect(Promise.all([first, second])).resolves.toMatchObject([
        { success: true, output: 'first' },
        { success: true, output: 'second' },
      ]);
      expect(sandbox.getActive()).toEqual([]);
    });
  });

  describe('getActive', () => {
    it('should track active containers during execution', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox();
      const promise = sandbox.execute('sleep 10');

      // Container should be active while running
      expect(sandbox.getActive().length).toBe(1);
      expect(sandbox.getActive()[0]).toMatch(/^codebuddy-sandbox-/);

      proc.emit('close', 0);
      await promise;

      // Container should be removed after completion
      expect(sandbox.getActive()).toEqual([]);
    });
  });

  describe('executeStreaming', () => {
    it.each([0, -1, 1.5, NaN, Infinity])('rejects an invalid capture budget before streaming spawn: %s', async (maxOutputSize) => {
      const sandbox = new DockerSandbox({ maxOutputSize });
      await expect(sandbox.executeStreaming('echo output').next()).rejects.toThrow('positive integer');
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(sandbox.getActive()).toEqual([]);
    });

    it('preserves UTF-8 characters split across stdout events', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);
      const sandbox = new DockerSandbox({ maxOutputSize: 100 });
      const iterator = sandbox.executeStreaming('echo unicode');
      const firstStep = iterator.next();
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce());
      const bytes = Buffer.from('déjà 🙂 fin');
      proc.stdout.emit('data', bytes.subarray(0, 2));
      proc.stdout.emit('data', bytes.subarray(2, 9));
      proc.stdout.emit('data', bytes.subarray(9));
      proc.emit('close', 0);

      let streamed = '';
      let step = await firstStep;
      while (!step.done) {
        streamed += step.value;
        step = await iterator.next();
      }
      expect(streamed).toBe('déjà 🙂 fin');
      expect(step.value.output).toBe(streamed);
    });

    it('should bound streamed and returned output consistently', async () => {
      const proc = createMockProcess();
      mockSpawn.mockReturnValue(proc);

      const sandbox = new DockerSandbox({ maxOutputSize: 100 });
      const iterator = sandbox.executeStreaming('cat large-file');
      const firstStep = iterator.next();
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce());

      proc.stdout.emit('data', Buffer.from('head-' + 'x'.repeat(200) + '-tail'));
      proc.stderr.emit('data', Buffer.from('warning: streaming fixture'));
      proc.emit('close', 0);

      const chunks: string[] = [];
      let step = await firstStep;
      while (!step.done) {
        chunks.push(step.value);
        step = await iterator.next();
      }

      expect(Buffer.byteLength(chunks.join(''), 'utf8')).toBeLessThanOrEqual(100);
      expect(Buffer.byteLength(step.value.output, 'utf8')).toBeLessThanOrEqual(100);
      expect(step.value.output).toContain('bytes omitted');
      expect(step.value.error).toBe('warning: streaming fixture');
    });
  });

  it('refuses arbitrary names and never prunes a shared label', async () => {
    const sandbox = new DockerSandbox();
    expect(await sandbox.kill('codebuddy-sandbox-abc12345')).toBe(false);
    expect(await sandbox.prune()).toBe(0);
    expect(mockSpawnSync).not.toHaveBeenCalled();
    expect(mockExecSync).not.toHaveBeenCalled();
  });

  it('keeps a normal close when abort follows in the same turn', async () => {
    const proc = createMockProcess();
    mockSpawn.mockReturnValue(proc);
    const controller = new AbortController();
    const sandbox = new DockerSandbox();
    const stopped = vi.fn();
    sandbox.on('container:stopped', stopped);
    const result = sandbox.execute('true', { signal: controller.signal });
    proc.emit('close', 0);
    controller.abort();
    await expect(result).resolves.toMatchObject({ success: true, exitCode: 0 });
    expect(proc.kill).not.toHaveBeenCalled();
    expect(stopped).toHaveBeenCalledOnce();
  });

  describe('dispose', () => {
    it('should kill all active containers and clear listeners', async () => {
      const proc1 = createMockProcess();
      const proc2 = createMockProcess();
      mockSpawn.mockReturnValueOnce(proc1).mockReturnValueOnce(proc2);

      const sandbox = new DockerSandbox();
      const p1 = sandbox.execute('sleep 100');
      const p2 = sandbox.execute('sleep 200');

      expect(sandbox.getActive().length).toBe(2);

      proc1.kill.mockImplementation(() => proc1.emit('close', 137));
      proc2.kill.mockImplementation(() => proc2.emit('close', 137));

      await sandbox.dispose();

      expect(sandbox.getActive()).toEqual([]);

      expect(proc1.kill).toHaveBeenCalledOnce();
      expect(proc2.kill).toHaveBeenCalledOnce();
      await Promise.allSettled([p1, p2]);
    });
  });
});

it('compares the native spelling of a short workspace with the expanded profile in both sandboxes', async () => {
  const root = makeTmpDir('docker-alias-');
  const short = path.join(root, 'WORKSP~1');
  const long = path.join(root, 'workspace with spaces');
  const profile = path.join(long, 'profile');
  const alias = path.join(short, 'PROFIL~1', 'child');
  mkdirSync(path.join(profile, 'child'), { recursive: true });
  mkdirSync(alias, { recursive: true });
  const native = fs.realpathSync.native;
  const resolve = vi.spyOn(fs.realpathSync, 'native').mockImplementation(target =>
    native(String(target) === short ? long : String(target) === alias ? path.join(profile, 'child') : target));
  try {
    vi.stubEnv('CODEBUDDY_HOME', profile);
    expect.soft(projectMetadataReadOnlyPaths(short)).toContain(path.join(short, 'profile'));
    const proc = createMockProcess();
    mockSpawn.mockClear().mockReturnValue(proc);
    const sandbox = new DockerSandbox({ workspaceMount: short, workspaceReadOnly: ['PROFIL~1/child'] });
    const promise = sandbox.execute('true');
    proc.emit('close', 0);
    await promise;
    expect.soft(mockSpawn.mock.calls[0][1]).toContain('/workspace/profile:ro,nosuid,nodev,noexec');
    expect(mockSpawn.mock.calls[0][1].join(' ')).not.toContain(':/workspace/PROFIL~1/child:ro');
  } finally { resolve.mockRestore(); vi.unstubAllEnvs(); removeTmpDir(root); }
});

// Windows cannot create a single segment containing ':' or '\'. The workspace itself
// is an unsafe profile on both systems, including alternate spellings of that root.
const unsafeProfiles = process.platform === 'win32' ? ['', '.', 'child/..'] : ['', 'bad:name', 'bad\\name'];
it.each(unsafeProfiles)('rejects an unsafe Docker profile before spawning: %s', async name => {
  const root = makeTmpDir('docker-invalid-');
  try {
    if (name && process.platform !== 'win32') mkdirSync(path.join(root, name));
    const profile = name && process.platform === 'win32' ? root + path.sep + name : path.join(root, name);
    vi.stubEnv('CODEBUDDY_HOME', profile);
    mockSpawn.mockClear().mockImplementation(() => { throw new Error('unexpected Docker spawn'); });
    const sandbox = new DockerSandbox({ workspaceMount: root });
    await expect(sandbox.execute('true')).rejects.toThrow(name && process.platform !== 'win32' ? /invalid Docker profile path/i : /Docker workspace/i);
    expect(mockSpawn).not.toHaveBeenCalled();
  } finally { mockSpawn.mockReset(); vi.unstubAllEnvs(); removeTmpDir(root); }
});
