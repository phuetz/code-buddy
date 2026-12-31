import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, renameSync,
  rmdirSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Local cross-process exclusion. Busy/crashed locks fail closed; never steal them. */
export function withFileLockSync<T>(
  file: string,
  update: () => T,
  message = 'Store unavailable'
): T {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch {
    throw new Error(message);
  }
  try {
    return update();
  } finally {
    rmdirSync(lock);
  }
}

// Linux start ticks (field 22, after the possibly parenthesized comm).
// Elsewhere the process-local time origin still distinguishes our own launches.
function processStart(pid: number): string | undefined {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
      if (ticks && /^\d+$/.test(ticks)) return 'linux-' + ticks;
    } catch { /* No procfs or no access to this process. */ }
  }
  return pid === process.pid ? 'local-' + performance.timeOrigin : undefined;
}

// A PID and its start ticks are comparable only inside the same PID namespace.
function pidNamespace(): string | undefined {
  if (process.platform !== 'linux') return;
  try {
    return /^pid:\[(\d+)\]$/.exec(readlinkSync('/proc/self/ns/pid'))?.[1];
  } catch { return; }
}

const namespace = pidNamespace();
const localStart = processStart(process.pid)!;
export const currentProcessStart = process.platform === 'linux'
  ? `ns-${namespace ?? 'unknown'}-${localStart}` : localStart;

// A bare local marker may belong to the host of a Linux guest. Older Linux
// versions wrote bare linux markers, which the host cannot check either.
function foreignStart(start: string): boolean {
  return start.startsWith(process.platform === 'linux' ? 'local-' : 'linux-');
}

export function processOwnerState(pid: number, start?: string): 'alive' | 'dead' | 'unknown' {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  // Check before kill: even ESRCH says nothing about a PID in another container.
  if (start?.startsWith('ns-')) {
    if (!namespace || !start.startsWith(`ns-${namespace}-`)) return 'unknown';
    start = start.slice(namespace.length + 4);
  } else if (start && foreignStart(start)) return 'unknown';
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    // Another account can own a reused PID. Its start ticks may still be readable.
    if (code !== 'EPERM') return 'unknown';
  }
  const actual = pid === process.pid ? localStart : processStart(pid);
  if (!actual || !start || !/^(linux-\d+|local-\d+(?:\.\d+)?)$/.test(start) ||
      actual.split('-')[0] !== start.split('-')[0]) return 'unknown';
  return actual === start ? 'alive' : 'dead';
}

// Never rename the observed lock away. A new owner publishes a NONEMPTY
// directory in one rename. Only the exact marker observed can be unlinked,
// and rmdir can only remove an empty directory, never a successor's lock.
function retire(lock: string, marker?: string): void {
  if (marker) unlinkSync(join(lock, marker));
  try {
    rmdirSync(lock);
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }
}

// A dead writer need not hide a complete journal from a read-only bridge.
export function journalOwnerActive(entries: string[]): boolean {
  return journalLockState(entries) !== 'free';
}

export function journalLockState(entries: string[]): 'busy' | 'free' | 'unknown' {
  if (!entries.length) return 'free';
  const match = /^(\d+)_(.+)_([a-f0-9-]{36})$/.exec(entries[0]!);
  if (entries.length !== 1 || !match) return 'unknown';
  const start = match[2]!;
  const state = processOwnerState(Number(match[1]), start);
  if (state === 'dead') return 'free';
  // A writer invisible from here may be working normally. Wait before suggesting removal.
  return state === 'alive' || start.startsWith('ns-') || start.startsWith('local-') || foreignStart(start)
    ? 'busy' : 'unknown';
}

// A crash between writing the marker and publishing the lock can leave a
// staging directory. Never recurse, follow links or guess from its age.
function retireAbandonedStaging(lock: string): void {
  const parent = dirname(lock);
  const prefix = basename(lock) + '.new-';
  const markerName = /^([1-9]\d*)_((?:ns-\d+-)?(?:linux-\d+|local-\d+(?:\.\d+)?))_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  let names: string[];
  try { names = readdirSync(parent); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length))) continue;
    const staging = join(parent, name);
    try {
      if (!lstatSync(staging).isDirectory()) continue;
      const entries = readdirSync(staging);
      if (entries.length !== 1) continue;
      const marker = entries[0]!;
      const owner = markerName.exec(marker);
      if (!owner || processOwnerState(Number(owner[1]), owner[2]) !== 'dead') continue;
      const info = lstatSync(join(staging, marker));
      if (info.isFile() && info.size === 0 && info.nlink === 1) retire(staging, marker);
    } catch { /* Another writer published it or ownership is uncertain. */ }
  }
}

export function tryJournalLock(file: string, legacyAgeMs: number) {
  const lock = file + '.lock';
  const info = lstatSync(lock, { throwIfNoEntry: false });
  if (info) {
    try {
      if (info.isFile() && info.size === 0 && Date.now() - info.mtimeMs >= legacyAgeMs) {
        // Old versions wrote an empty file. unlink cannot remove a new directory.
        unlinkSync(lock);
      } else if (info.isDirectory()) {
        const entries = readdirSync(lock);
        if (journalOwnerActive(entries)) return;
        retire(lock, entries[0]);
      } else return;
    } catch (error) {
      // Another contender retired it first, or published its directory.
      if (['ENOENT', 'EISDIR', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
      throw error;
    }
  }
  const marker = `${process.pid}_${currentProcessStart}_${randomUUID()}`;
  const staging = mkdtempSync(lock + '.new-');
  try {
    writeFileSync(join(staging, marker), '', { flag: 'wx', mode: 0o600 });
    renameSync(staging, lock);
  } catch (error) {
    retire(staging, existsSync(join(staging, marker)) ? marker : undefined);
    if (['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '') || existsSync(lock)) return;
    throw error;
  }
  retireAbandonedStaging(lock);
  return {
    owned: () => existsSync(join(lock, marker)),
    release: () => retire(lock, marker),
  };
}
