import { spawn, spawnSync, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { BackgroundTaskManager } from '../../src/agent/background-tasks.js';

vi.mock('child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const impl = {
  spawn: vi.fn(),
  spawnSync: vi.fn(),
};
  return { ...actual, ...impl, default: { ...actual, ...impl } };
});

vi.mock('../../src/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

function createMockChildProcess(pid: number = 12345): ChildProcess & EventEmitter {
  const proc = new EventEmitter() as ChildProcess & EventEmitter;
  Object.defineProperty(proc, 'pid', { value: pid, writable: true });
  Object.defineProperty(proc, 'stdout', { value: new EventEmitter(), writable: true });
  Object.defineProperty(proc, 'stderr', { value: new EventEmitter(), writable: true });
  proc.kill = vi.fn().mockReturnValue(true);
  return proc;
}

describe('BackgroundTaskManager (agent)', () => {
  let manager: BackgroundTaskManager;
  let mockSpawn: import('vitest').MockedFunction<typeof spawn>;
  let mockSpawnSync: import('vitest').MockedFunction<typeof spawnSync>;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new BackgroundTaskManager();
    mockSpawn = spawn as import('vitest').MockedFunction<typeof spawn>;
    mockSpawnSync = spawnSync as import('vitest').MockedFunction<typeof spawnSync>;
    // `bash --version` reports no Bash (the Windows cmd path below); taskkill succeeds.
    mockSpawnSync.mockImplementation(((command: string) => ({
      status: command === 'bash' ? 1 : 0,
      stdout: '',
      stderr: '',
    })) as unknown as typeof spawnSync);
  });

  afterEach(() => {
    // Mocked children carry a fake PID: never signal a real process group while cleaning up.
    const processKillSpy = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
    try {
      manager.cleanup();
    } finally {
      processKillSpy.mockRestore();
    }
  });

  it('launchTask uses platform-appropriate shell arguments', () => {
    const child = createMockChildProcess();
    mockSpawn.mockReturnValue(child);

    manager.launchTask('echo hello');

    expect(mockSpawn).toHaveBeenCalledTimes(1);
    const [cmd, args, options] = mockSpawn.mock.calls[0];

    if (process.platform === 'win32') {
      expect(String(cmd).toLowerCase()).toContain('cmd');
      expect(args).toEqual(['/d', '/s', '/c', 'echo hello']);
      expect(options?.detached).toBe(false);
    } else {
      expect(cmd).toBe('bash');
      expect(args).toEqual(['-c', 'echo hello']);
      expect(options?.detached).toBe(true);
    }

    expect(options?.windowsHide).toBe(true);
    expect(options?.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('killTask targets process group on Unix and the process tree on Windows', () => {
    const child = createMockChildProcess();
    mockSpawn.mockReturnValue(child);

    const id = manager.launchTask('sleep 60');
    const processKillSpy = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);

    try {
      const killed = manager.killTask(id);
      expect(killed).toBe(true);

      if (process.platform === 'win32') {
        expect(mockSpawnSync).toHaveBeenCalledWith(
          expect.stringMatching(/taskkill\.exe$/i),
          ['/PID', '12345', '/T', '/F'],
          expect.objectContaining({ windowsHide: true }),
        );
      } else {
        expect(processKillSpy).toHaveBeenCalledWith(-12345, 'SIGTERM');
      }
    } finally {
      processKillSpy.mockRestore();
    }
  });

  // A kill that could not be delivered is reported, not announced as done: the task stays
  // tracked so cleanup() and the caller can see it is still running.
  it('killTask reports kill errors and keeps tracking the task', () => {
    const child = createMockChildProcess();
    child.kill = vi.fn().mockImplementation(function() {
      throw new Error('kill failed');
    });
    mockSpawn.mockReturnValue(child);

    const id = manager.launchTask('sleep 60');
    const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(function() {
      throw new Error('group kill failed');
    });

    const programFiles = process.env.ProgramFiles;
    const programW6432 = process.env.ProgramW6432;
    // Windows: taskkill fails and the PowerShell 7 fallback cannot be found.
    mockSpawnSync.mockImplementation(((command: string) => ({
      status: 1,
      stdout: '',
      stderr: command === 'bash' ? '' : 'Access is denied.',
    })) as unknown as typeof spawnSync);
    process.env.ProgramFiles = '/nonexistent-program-files';
    delete process.env.ProgramW6432;

    try {
      let killed: boolean | undefined;
      expect(() => { killed = manager.killTask(id); }).not.toThrow();
      expect(killed).toBe(false);
      const task = manager.getTask(id);
      expect(task?.status).toBe('running');
      expect(manager.getTaskOutput(id)).toContain(`Failed to terminate task ${id}`);
    } finally {
      processKillSpy.mockRestore();
      if (programFiles === undefined) delete process.env.ProgramFiles;
      else process.env.ProgramFiles = programFiles;
      if (programW6432 === undefined) delete process.env.ProgramW6432;
      else process.env.ProgramW6432 = programW6432;
    }
  });

  it('killTask returns false when task does not exist', () => {
    expect(manager.killTask('bg-999')).toBe(false);
  });
});
