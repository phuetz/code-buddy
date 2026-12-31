import { logger } from './logger.js';
import type { SpawnOptions } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { statSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// A shell can disappear before its children. The guard enters a non-breakaway
// job BEFORE launching anything, and keeps its sole, non-inheritable handle.
// Closing that handle (including forced termination) stops the entire job.
// No command, user data or environment value is interpolated into this source.
const source = String.raw`
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

class Guard {
  [DllImport("kernel32")] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32")] static extern bool SetInformationJobObject(IntPtr job, int type, byte[] info, int size);
  [DllImport("kernel32")] static extern bool QueryInformationJobObject(IntPtr job, int type, [Out] byte[] info, int size, IntPtr written);
  [DllImport("kernel32")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

  [DllImport("kernel32")] static extern IntPtr GetStdHandle(int id);
  [DllImport("kernel32")] static extern bool SetHandleInformation(IntPtr handle, int mask, int flags);

  [StructLayout(LayoutKind.Sequential)]
  struct Startup {
    public int size;
    public IntPtr reserved, desktop, title;
    public int x, y, w, h, cols, rows, fill, flags;
    public short show, count;
    public IntPtr data, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Child { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string app, System.Text.StringBuilder command, IntPtr pa, IntPtr ta,
    bool inherit, int flags, IntPtr env, string cwd, ref Startup startup, out Child child);
  [DllImport("kernel32")] static extern int WaitForSingleObject(IntPtr handle, int ms);
  [DllImport("kernel32")] static extern bool GetExitCodeProcess(IntPtr handle, out int code);

  // Skip our own executable name. Leave the actual command line
  // verbatim, in particular cmd's /s /c quoting and empty arguments.
  static string Tail(string line) {
    int end = line[0] == '"' ? line.IndexOf('"', 1) + 1 : line.IndexOf(' ');
    return end < 0 ? "" : line.Substring(end).TrimStart();
  }

  static int Main(string[] args) {
    var job = CreateJobObject(IntPtr.Zero, null);
    // JOBOBJECT_EXTENDED_LIMIT_INFORMATION.BasicLimitInformation.LimitFlags
    var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
    BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // KILL_ON_JOB_CLOSE
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length) ||
        !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle)) {
      Console.Error.WriteLine("Windows job unavailable");
      return 125;
    }
    if (args.Length == 0) return 0; // installation probe, no user command
    try {
      for (int id = -10; id >= -12; --id) SetHandleInformation(GetStdHandle(id), 1, 1);
      var startup = new Startup {
        size = Marshal.SizeOf(typeof(Startup)), flags = 0x100,
        input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
      };
      Child child;
      var command = new System.Text.StringBuilder(Tail(Environment.CommandLine));
      if (!CreateProcess(args[0], command, IntPtr.Zero, IntPtr.Zero, true, 0x08000000,
                         IntPtr.Zero, null, ref startup, out child))
        throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      {
        if (WaitForSingleObject(child.process, -1) != 0) return 125;
        int code;
        if (!GetExitCodeProcess(child.process, out code)) return 125;
        // JOBOBJECT_BASIC_ACCOUNTING_INFORMATION.ActiveProcesses (includes us).
        var stats = new byte[48];
        while (true) {
          if (!QueryInformationJobObject(job, 1, stats, stats.Length, IntPtr.Zero)) return 125;
          if (BitConverter.ToUInt32(stats, 40) <= 1) return code;
          Thread.Sleep(10);
        }
      }
    } catch (System.ComponentModel.Win32Exception e) {
      Console.Error.WriteLine("Windows job spawn failed: " + e.NativeErrorCode);
      return 125;
    }
  }
}
`;

// undefined = not tried, null = disabled for the lifetime of the process.
// The synchronous first use also serializes simultaneous callers.
let guard: string | null | undefined;
let cleanup: (() => void) | undefined;

function disableGuard(): void {
  if (guard === null) return;
  guard = null;
  cleanup?.();
  logger.warn('Windows job supervision unavailable. Using taskkill /T for process trees.');
}

function windowsJobGuard(): string | null {
  if (guard !== undefined) return guard;
  try {
    const root = process.env.SystemRoot;
    if (!root || !path.isAbsolute(root)) throw new Error('Windows system directory unavailable');
    const dir = mkdtempSync(path.join(tmpdir(), 'buddy-job-'));
    const remove = () => {
      try {
        // Recursive rmSync can silently skip a non-ASCII Windows path.
        // The compiler writes flat files in this private directory.
        for (const file of readdirSync(dir)) unlinkSync(path.join(dir, file));
        rmdirSync(dir);
        process.removeListener('exit', remove);
      } catch { /* a running guard may still hold the executable until exit */ }
    };
    cleanup = remove;
    process.once('exit', remove);
    const compiler = path.join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
    writeFileSync(path.join(dir, 'guard.cs'), source, { flag: 'wx' });
    const options = {
      cwd: dir, windowsHide: true, timeout: 5000, stdio: 'ignore' as const,
      env: { SystemRoot: root, TEMP: dir, TMP: dir },
    };
    execFileSync(compiler, ['/nologo', '/target:exe', 'guard.cs'], options);
    const binary = path.join(dir, 'guard.exe');
    // Check execution policy and job assignment before handing over a command.
    execFileSync(binary, [], options);
    guard = binary;
    return guard;
  } catch {
    disableGuard();
    return null;
  }
}

function executable(file: string, options: SpawnOptions): string {
  const cwd = String(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const search = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const dirs = /[\\/]/.test(file) ? [cwd] : [cwd, ...search.split(';')];
  for (const dir of dirs) {
    for (const suffix of path.extname(file) ? [''] : ['.com', '.exe']) {
      const candidate = path.resolve(cwd, dir.replace(/^"|"$/g, ''), file + suffix);
      if (/\.(exe|com)$/i.test(candidate) && statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
    }
  }
  throw Object.assign(new Error('spawn ENOENT: ' + file), { code: 'ENOENT' });
}

export function windowsJobCommand(file: string, args: readonly string[], options: SpawnOptions) {
  const command = windowsJobGuard();
  if (!command) return undefined;
  if (options.shell) {
    const shell = typeof options.shell === 'string' ? options.shell : process.env.ComSpec ?? 'cmd.exe';
    args = ['/d', '/s', '/c', '"' + [file, ...args].join(' ') + '"'];
    file = shell;
    options = { ...options, shell: false, windowsVerbatimArguments: true };
  }
  const target = executable(file, options);
  const verbatim = options.windowsVerbatimArguments;
  return {
    disableGuard, command, args: [verbatim ? '"' + target + '"' : target, ...args],
    options: { ...options, windowsHide: true, argv0: verbatim ? '"' + command + '"' : command },
  };
}
