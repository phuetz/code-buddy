import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

/**
 * Canonical form of a path, for both sides of an assertion.
 *
 * `realpathSync` resolves symlinks (macOS `/var` -> `/private/var`) but leaves a
 * Windows 8.3 short name (`C:\Users\RUNNER~1\...`, the shape `os.tmpdir()`
 * returns on GitHub runners) untouched. Only the native binding expands it, so a
 * fixture path and a path printed by a subprocess only compare after this call.
 */
export function canonicalPath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return realpathSync(target);
  }
}

/** Directory junctions do not need Windows' separate file symlink privilege. */
export const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';

export function canCreateSymlink(type: 'file' | 'dir' = 'file'): boolean {
  if (process.platform !== 'win32') return true;
  const dir = mkdtempSync(join(tmpdir(), 'file-link-'));
  try {
    const target = join(dir, 'target');
    if (type === 'dir') mkdirSync(target);
    else writeFileSync(target, '');
    symlinkSync(target, join(dir, 'alias'), type);
    return true;
  } catch (error) {
    const cause = error as NodeJS.ErrnoException;
    if (cause.syscall === 'symlink' && cause.code === 'EPERM') return false;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const pythonExecutable = process.platform === 'win32' ? 'python' : 'python3';

export function bashExecutable(): string {
  if (process.platform === 'win32') {
    const gitPaths = spawnSync('where.exe', ['git'], {
      encoding: 'utf8', timeout: 5_000, windowsHide: true,
    }).stdout?.trim().split(/\r?\n/).filter(Boolean) ?? [];
    for (const git of gitPaths) {
      const candidate = resolve(dirname(git), '..', 'bin', 'bash.exe');
      if (existsSync(candidate)) return candidate;
    }
  }
  return 'bash';
}

/** WSL may run `exit 0` while being unable to open a native Windows script path. */
export function hasBash(): boolean {
  const probe = process.platform === 'win32'
    ? 'case "$OSTYPE" in msys*|cygwin*) exit 0 ;; *) exit 1 ;; esac'
    : 'exit 0';
  return spawnSync(bashExecutable(), ['-c', probe], { timeout: 5_000, windowsHide: true }).status === 0;
}

/** Never execute a .sh directly: Windows does not interpret its shebang. */
export function spawnBashScript(
  script: string,
  args: string[],
  options: SpawnSyncOptionsWithStringEncoding,
) {
  return spawnSync(bashExecutable(), [script.replace(/\\/g, '/'), ...args.map((arg) =>
    /^[A-Za-z]:[\\/]/.test(arg) ? arg.replace(/\\/g, '/') : arg)], { ...options, windowsHide: true });
}

/** DISPLAY is a Linux contract; select that backend even on desktop CI hosts. */
export function forceLinuxWithoutDisplay(): () => void {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' });
  const display = process.env.DISPLAY;
  const wayland = process.env.WAYLAND_DISPLAY;
  delete process.env.DISPLAY;
  delete process.env.WAYLAND_DISPLAY;
  return () => {
    Object.defineProperty(process, 'platform', descriptor);
    if (display === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = display;
    if (wayland === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = wayland;
  };
}
