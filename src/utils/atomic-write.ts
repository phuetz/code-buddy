import { promises as fsPromises } from 'node:fs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { isMissingConfigFile } from './config-file.js';
import { logger } from './logger.js';

type AtomicData = string | Uint8Array;

export interface AtomicWriteFileHandle {
  writeFile(data: AtomicData, options?: { encoding?: BufferEncoding }): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Small injectable filesystem surface. The seam makes interruption tests
 * deterministic without replacing the process-wide fs implementation.
 */
export interface AtomicWriteFileSystem {
  mkdir(directory: string, options: { recursive?: boolean }): Promise<void>;
  open(filePath: string, flags: string, mode: number): Promise<AtomicWriteFileHandle>;
  rename(from: string, to: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  chmod(filePath: string, mode: number): Promise<void>;
  readdir(directory: string): Promise<string[]>;
  stat(filePath: string): Promise<{ mtimeMs: number }>;
}

export interface AtomicWriteOptions {
  /** State files default to owner-only permissions. */
  mode?: number;
  fileSystem?: AtomicWriteFileSystem;
  /** Recheck a caller's lock immediately before each asynchronous replacement. */
  beforeRename?: () => void;
}

export interface AtomicReadOptions<T> extends AtomicWriteOptions {
  isValid?: (value: unknown) => value is T;
}

const DEFAULT_MODE = 0o600;
/**
 * Windows rename budget. A concurrent reader or an antivirus scan can hold the
 * destination open for over a second, which the previous six attempts
 * (0.31 s cumulated) did not cover: eight attempts spread ~2.5 s of backoff.
 */
const WIN32_RENAME_ATTEMPTS = 8;
const WIN32_RENAME_BASE_DELAY_MS = 20;
const warnedReadPaths = new Set<string>();

const defaultFileSystem: AtomicWriteFileSystem = {
  mkdir: async (directory, options) => {
    await fsPromises.mkdir(directory, options);
  },
  open: async (filePath, flags, mode): Promise<AtomicWriteFileHandle> => {
    const handle = await fsPromises.open(filePath, flags, mode);
    return handle;
  },
  rename: (from, to) => fsPromises.rename(from, to),
  unlink: filePath => fsPromises.unlink(filePath),
  chmod: (filePath, mode) => fsPromises.chmod(filePath, mode),
  readdir: directory => fsPromises.readdir(directory, { encoding: 'utf8' }),
  stat: async filePath => {
    const fileStat = await fsPromises.stat(filePath);
    return { mtimeMs: fileStat.mtimeMs };
  },
};

function createTemporaryPath(filePath: string): string {
  return `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

function isWindowsLock(error: unknown): boolean {
  return process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(error) ?? '');
}

function windowsRetryDelay(error: unknown, retry: number): number | undefined {
  if (!isWindowsLock(error) || retry >= WIN32_RENAME_ATTEMPTS - 1) return undefined;
  return WIN32_RENAME_BASE_DELAY_MS * 2 ** retry;
}

/** Retry just the blocked filesystem operation, never the entire write. */
export function retryWindowsFileOperationSync(operation: () => void, kind: 'rename' | 'cleanup' = 'cleanup'): void {
  // Blocking the event loop costs more than delaying an async writer.
  const delays = kind === 'rename' ? [10, 25, 50, 100, 200] : [10, 25, 50];
  for (let retry = 0; ; retry++) {
    try {
      return operation();
    } catch (error) {
      const delay = isWindowsLock(error) ? delays[retry] : undefined;
      if (delay === undefined) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === 'ENOENT';
}

function isIgnorableDirectorySyncError(error: unknown): boolean {
  const code = errorCode(error);
  return code === 'EBADF' || code === 'EISDIR' || code === 'ENOTSUP' || code === 'EPERM';
}

async function syncDirectory(filePath: string, fileSystem: AtomicWriteFileSystem): Promise<void> {
  let directoryHandle: AtomicWriteFileHandle | undefined;
  try {
    directoryHandle = await fileSystem.open(path.dirname(filePath), 'r', DEFAULT_MODE);
    await directoryHandle.sync();
  } catch (error) {
    if (!isIgnorableDirectorySyncError(error)) {
      throw error;
    }
  } finally {
    await directoryHandle?.close().catch(() => undefined);
  }
}

const activeWrites = new Map<string, Promise<void>>();

async function writeFileAtomicDirect(
  filePath: string,
  data: AtomicData,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? DEFAULT_MODE;
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const directory = path.dirname(filePath);
  const temporaryPath = createTemporaryPath(filePath);
  let fileHandle: AtomicWriteFileHandle | undefined;
  let closed = false;

  await fileSystem.mkdir(directory, { recursive: true });
  try {
    fileHandle = await fileSystem.open(temporaryPath, 'w', mode);
    await fileHandle.writeFile(data, typeof data === 'string' ? { encoding: 'utf8' } : undefined);
    await fileHandle.sync();
    await fileHandle.close();
    closed = true;
    await fileSystem.chmod(temporaryPath, mode);
    // Windows readers/antivirus can briefly hold the destination open. Keep the
    // same durable temporary and never delete the existing destination to retry.
    for (let retry = 0; ; retry++) {
      try {
        options.beforeRename?.();
        await fileSystem.rename(temporaryPath, filePath);
        break;
      } catch (error) {
        const delay = windowsRetryDelay(error, retry);
        if (delay === undefined) throw error;
        await new Promise<void>(resolve => setTimeout(resolve, delay));
      }
    }
    await syncDirectory(filePath, fileSystem);
    await fileSystem.chmod(filePath, mode);
  } catch (error) {
    if (fileHandle && !closed) {
      await fileHandle.close().catch(() => undefined);
    }
    await fileSystem.unlink(temporaryPath).catch(() => undefined);
    throw error;
  }
}

/** Write a file through a same-directory temporary file and durable rename. */
export async function writeFileAtomic(
  filePath: string,
  data: AtomicData,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const canonical = path.resolve(filePath);
  const previous = activeWrites.get(canonical) ?? Promise.resolve();
  // L'échec d'une écriture ne doit pas empêcher la suivante de démarrer : la
  // chaîne sert à ordonner, pas à propager.
  const current = previous.then(
    () => writeFileAtomicDirect(filePath, data, options),
    () => writeFileAtomicDirect(filePath, data, options),
  );
  /*
   * C'est cette promesse silencieuse qui est rangée dans la table, et c'est
   * elle que le nettoyage compare : ranger une promesse et en comparer une
   * autre laisserait une entrée par chemin écrit, pour toujours.
   */
  const queued = current.catch(() => {});
  activeWrites.set(canonical, queued);
  try {
    await current;
  } finally {
    if (activeWrites.get(canonical) === queued) {
      activeWrites.delete(canonical);
    }
  }
}

export async function writeJsonAtomic<T>(
  filePath: string,
  value: T,
  options: AtomicWriteOptions = {},
): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

function writeFileAtomicSyncImpl(filePath: string, data: AtomicData, mode: number, onRenamed?: () => void): void {
  const directory = path.dirname(filePath);
  const temporaryPath = createTemporaryPath(filePath);
  let descriptor: number | undefined;
  let closed = false;

  fs.mkdirSync(directory, { recursive: true });
  try {
    descriptor = fs.openSync(temporaryPath, 'w', mode);
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    closed = true;
    retryWindowsFileOperationSync(() => fs.renameSync(temporaryPath, filePath), 'rename');
    // The target has changed even if directory sync or chmod subsequently fails.
    onRenamed?.();
    try {
      const directoryDescriptor = fs.openSync(directory, 'r');
      try {
        fs.fsyncSync(directoryDescriptor);
      } finally {
        fs.closeSync(directoryDescriptor);
      }
    } catch (error) {
      if (!isIgnorableDirectorySyncError(error)) {
        throw error;
      }
    }
    fs.chmodSync(filePath, mode);
  } catch (error) {
    if (descriptor !== undefined && !closed) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Preserve the original write error.
      }
    }
    try {
      retryWindowsFileOperationSync(() => fs.unlinkSync(temporaryPath));
    } catch {
      // The rename may already have consumed the temporary file.
    }
    throw error;
  }
}

/** Synchronous counterpart for legacy companion/configuration code paths. */
export function writeFileAtomicSync(
  filePath: string,
  data: AtomicData,
  options: Pick<AtomicWriteOptions, 'mode'> & { onRenamed?: () => void } = {},
): void {
  writeFileAtomicSyncImpl(filePath, data, options.mode ?? DEFAULT_MODE, options.onRenamed);
}

export function writeJsonAtomicSync<T>(
  filePath: string,
  value: T,
  options: Pick<AtomicWriteOptions, 'mode'> = {},
): void {
  writeFileAtomicSyncImpl(filePath, `${JSON.stringify(value, null, 2)}\n`, options.mode ?? DEFAULT_MODE);
}

function warnUnreadable(filePath: string, reason: string): void {
  if (warnedReadPaths.has(filePath)) {
    return;
  }
  warnedReadPaths.add(filePath);
  logger.warn(`State file ${filePath} is empty or unreadable; using fallback`, { path: filePath, reason });
}

function isValidValue<T>(value: unknown, options: AtomicReadOptions<T>): value is T {
  return options.isValid ? options.isValid(value) : true;
}

/**
 * `<file>.tmp.<pid>.<suffix>` whose writer still runs: a write in progress, not
 * a leftover. Its author will rename it, or drop it.
 */
function hasLiveWriter(entry: string, basename: string): boolean {
  const pid = Number(/^\.tmp\.(\d+)\./.exec(entry.slice(basename.length))?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/**
 * Copies able to repair `filePath`. When the main file is missing, only the
 * deliberate `.bak` counts: a leftover temporary would bring back a file that
 * was deleted, or publish one that was never finished.
 */
async function recoveryCandidates(
  filePath: string,
  fileSystem: AtomicWriteFileSystem,
  mainFileMissing: boolean,
): Promise<string[]> {
  if (mainFileMissing) return [`${filePath}.bak`];
  const directory = path.dirname(filePath);
  const basename = path.basename(filePath);
  let entries: string[];
  try {
    entries = await fileSystem.readdir(directory);
  } catch {
    return [];
  }

  const temporaryPaths = await Promise.all(
    entries
      .filter(entry => entry === `${basename}.tmp` || entry.startsWith(`${basename}.tmp.`))
      .filter(entry => !hasLiveWriter(entry, basename))
      .map(async entry => {
        const candidate = path.join(directory, entry);
        try {
          const fileStat = await fileSystem.stat(candidate);
          return { candidate, mtimeMs: fileStat.mtimeMs };
        } catch {
          return undefined;
        }
      }),
  );
  temporaryPaths.sort((left, right) => (right?.mtimeMs ?? 0) - (left?.mtimeMs ?? 0));
  return [
    `${filePath}.bak`,
    ...temporaryPaths.flatMap(item => item ? [item.candidate] : []),
  ];
}

async function readTextCandidate(filePath: string): Promise<string | undefined> {
  try {
    const contents = await fsPromises.readFile(filePath, 'utf8');
    return contents.trim() ? contents : undefined;
  } catch {
    return undefined;
  }
}

/** Read JSON state defensively, recovering a valid .bak or temporary file. */
export async function readJsonAtomic<T>(
  filePath: string,
  fallback: T,
  options: AtomicReadOptions<T> & {
    /** Use a recovery copy in memory without replacing or creating the primary file. */
    persistRecovery?: boolean;
    /** Serialize recovery with writers or deleters while leaving healthy reads lock-free. */
    withRecoveryLock?: (recover: () => Promise<T>) => Promise<T>;
  } = {},
): Promise<T> {
  let contents: string;
  let mainFileMissing = false;
  try {
    contents = await fsPromises.readFile(filePath, 'utf8');
  } catch (error) {
    if (!isMissing(error)) {
      warnUnreadable(filePath, String(error));
    } else {
      mainFileMissing = true;
    }
    contents = '';
  }

  if (contents.trim()) {
    try {
      const value: unknown = JSON.parse(contents);
      if (isValidValue(value, options)) {
        return value as T;
      }
    } catch {
      // Fall through to one warning, recovery, and the caller's fallback.
    }
  }

  if (!mainFileMissing) {
    warnUnreadable(filePath, 'empty or invalid JSON');
  }
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  for (const candidate of await recoveryCandidates(filePath, fileSystem, mainFileMissing)) {
    const candidateContents = await readTextCandidate(candidate);
    if (!candidateContents) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(candidateContents);
      if (!isValidValue(value, options)) {
        continue;
      }
      if (options.withRecoveryLock) {
        // The primary or the candidate may have changed while acquiring the lock.
        const { withRecoveryLock, ...lockedOptions } = options;
        return await withRecoveryLock(() => readJsonAtomic(filePath, fallback, lockedOptions));
      }
      if (options.persistRecovery !== false) await writeJsonAtomic(filePath, value, options);
      return value as T;
    } catch {
      // Try the next recovery candidate.
    }
  }
  return fallback;
}

function recoveryCandidatesSync(filePath: string): string[] {
  if (!fs.existsSync(filePath)) return [`${filePath}.bak`];
  const directory = path.dirname(filePath);
  const basename = path.basename(filePath);
  let entries: string[];
  try {
    entries = fs.readdirSync(directory, { encoding: 'utf8' });
  } catch {
    return [];
  }
  const temporaryPaths = entries
    .filter(entry => entry === `${basename}.tmp` || entry.startsWith(`${basename}.tmp.`))
    .filter(entry => !hasLiveWriter(entry, basename))
    .map(candidate => {
      const candidatePath = path.join(directory, candidate);
      try {
        return { candidatePath, mtimeMs: fs.statSync(candidatePath).mtimeMs };
      } catch {
        return undefined;
      }
    })
    .filter((item): item is { candidatePath: string; mtimeMs: number } => Boolean(item))
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .map(item => item.candidatePath);
  return [`${filePath}.bak`, ...temporaryPaths];
}

function readTextCandidateSync(filePath: string): string | undefined {
  try {
    const contents = fs.readFileSync(filePath, 'utf8');
    return contents.trim() ? contents : undefined;
  } catch {
    return undefined;
  }
}

function parseJsonLines<T>(
  contents: string,
  isValid: (value: unknown) => value is T,
): { values: T[]; invalid: boolean } {
  const values: T[] = [];
  let invalid = false;
  for (const line of contents.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const value: unknown = JSON.parse(line);
      if (isValid(value)) values.push(value);
      else invalid = true;
    } catch {
      invalid = true;
    }
  }
  return { values, invalid };
}

/** Synchronous JSON reader with the same empty/corrupt recovery policy. */
export function readJsonAtomicSync<T>(
  filePath: string,
  fallback: T,
  options: Pick<AtomicReadOptions<T>, 'mode' | 'isValid'> & {
    /** Treat only ENOENT as empty, bypassing recovery for an absent file. */
    strictRead?: boolean;
    /** Preserve invalid input before replacing it, under the caller's lock. */
    onCorrupt?: (contents: Buffer) => void;
    /** `false`: use a recovery copy without writing it over the damaged file. */
    persistRecovery?: boolean;
    /** Apply the caller's file policy before opening any recovery copy. */
    allowRecovery?: (candidate: string) => boolean;
  } = {},
): T {
  let contents: string | Buffer | undefined;
  try {
    contents = options.onCorrupt ? fs.readFileSync(filePath) : fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (options.strictRead) {
      if (isMissingConfigFile(filePath, error)) return fallback;
      throw error;
    }
    if (!isMissingConfigFile(filePath, error)) warnUnreadable(filePath, String(error));
  }
  if (contents) {
    try {
      const value: unknown = JSON.parse(contents.toString());
      if (!options.isValid || options.isValid(value)) {
        return value as T;
      }
    } catch {
      // Fall through to one warning, recovery, and the caller's fallback.
    }
  }
  if (contents !== undefined) {
    warnUnreadable(filePath, 'empty or invalid JSON');
    if (Buffer.isBuffer(contents)) options.onCorrupt?.(contents);
  }
  for (const candidate of recoveryCandidatesSync(filePath)) {
    if (options.allowRecovery && !options.allowRecovery(candidate)) continue;
    const candidateContents = readTextCandidateSync(candidate);
    if (!candidateContents) {
      continue;
    }
    try {
      const value: unknown = JSON.parse(candidateContents);
      if (options.isValid && !options.isValid(value)) {
        continue;
      }
      if (options.persistRecovery !== false) writeJsonAtomicSync(filePath, value, { mode: options.mode });
      return value as T;
    } catch {
      // Try the next recovery candidate.
    }
  }
  return fallback;
}

/** Synchronous text reader with the same empty/corrupt recovery policy. */
export function readTextAtomicSync(
  filePath: string,
  fallback: string,
  options: Pick<AtomicWriteOptions, 'mode'> = {},
): string {
  const contents = readTextCandidateSync(filePath);
  if (contents) {
    return contents;
  }
  if (fs.existsSync(filePath)) {
    warnUnreadable(filePath, 'empty or invalid text');
  }
  for (const candidate of recoveryCandidatesSync(filePath)) {
    const candidateContents = readTextCandidateSync(candidate);
    if (candidateContents) {
      writeFileAtomicSync(filePath, candidateContents, options);
      return candidateContents;
    }
  }
  return fallback;
}

/** Synchronous counterpart for append-only JSONL state files. */
export function readJsonLinesAtomicSync<T>(
  filePath: string,
  fallback: T[],
  isValid: (value: unknown) => value is T,
): T[] {
  const contents = readTextCandidateSync(filePath);
  if (!contents && !fs.existsSync(filePath)) return recoverJsonLinesSync(filePath, fallback, isValid);
  if (!contents) {
    warnUnreadable(filePath, 'empty JSONL');
    return recoverJsonLinesSync(filePath, fallback, isValid);
  }
  const parsed = parseJsonLines(contents, isValid);
  if (!parsed.invalid) return parsed.values;
  warnUnreadable(filePath, 'truncated or invalid JSONL entry');
  return recoverJsonLinesSync(filePath, parsed.values.length ? parsed.values : fallback, isValid, parsed.values.length);
}

function recoverJsonLinesSync<T>(
  filePath: string,
  fallback: T[],
  isValid: (value: unknown) => value is T,
  validLines = 0,
): T[] {
  for (const candidate of recoveryCandidatesSync(filePath)) {
    const candidateContents = readTextCandidateSync(candidate);
    if (!candidateContents) continue;
    const parsed = parseJsonLines(candidateContents, isValid);
    if (parsed.invalid || parsed.values.length <= validLines) continue;
    try {
      writeFileAtomicSync(filePath, candidateContents);
      return parsed.values;
    } catch {
      // Try the next recovery candidate.
    }
  }
  return fallback;
}

/** Read text state defensively, recovering a valid .bak or temporary file. */
export async function readTextAtomic(
  filePath: string,
  fallback: string,
  options: AtomicWriteOptions = {},
): Promise<string> {
  let contents: string | undefined;
  let mainFileMissing = false;
  try {
    contents = await fsPromises.readFile(filePath, 'utf8');
  } catch (error) {
    if (!isMissing(error)) {
      warnUnreadable(filePath, String(error));
    } else {
      mainFileMissing = true;
    }
  }
  if (contents?.trim()) {
    return contents;
  }

  if (!mainFileMissing) {
    warnUnreadable(filePath, 'empty or invalid text');
  }
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  for (const candidate of await recoveryCandidates(filePath, fileSystem, mainFileMissing)) {
    const candidateContents = await readTextCandidate(candidate);
    if (candidateContents) {
      await writeFileAtomic(filePath, candidateContents, options);
      return candidateContents;
    }
  }
  return fallback;
}

/** Read an append-only JSONL state file, skipping a torn/invalid line once. */
export async function readJsonLinesAtomic<T>(
  filePath: string,
  fallback: T[],
  isValid: (value: unknown) => value is T,
): Promise<T[]> {
  let contents: string;
  try {
    contents = await fsPromises.readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissing(error)) return recoverJsonLines(filePath, fallback, isValid, 0, true);
    warnUnreadable(filePath, String(error));
    return fallback;
  }
  if (!contents.trim()) {
    warnUnreadable(filePath, 'empty JSONL');
    return recoverJsonLines(filePath, fallback, isValid);
  }

  const parsed = parseJsonLines(contents, isValid);
  if (!parsed.invalid) return parsed.values;
  warnUnreadable(filePath, 'truncated or invalid JSONL entry');
  return recoverJsonLines(filePath, parsed.values.length ? parsed.values : fallback, isValid, parsed.values.length);
}

/** `validLines`: a copy must hold more than what the journal still has to replace it. */
async function recoverJsonLines<T>(
  filePath: string,
  fallback: T[],
  isValid: (value: unknown) => value is T,
  validLines = 0,
  mainFileMissing = false,
): Promise<T[]> {
  const fileSystem = defaultFileSystem;
  for (const candidate of await recoveryCandidates(filePath, fileSystem, mainFileMissing)) {
    const candidateContents = await readTextCandidate(candidate);
    if (!candidateContents) continue;
    const parsed = parseJsonLines(candidateContents, isValid);
    if (parsed.invalid || parsed.values.length <= validLines) continue;
    try {
      await writeFileAtomic(filePath, candidateContents);
      return parsed.values;
    } catch {
      // Try the next recovery candidate.
    }
  }
  return fallback;
}

/** Reset the process-local warning guard; intended for isolated tests. */
export function resetAtomicReadWarningsForTests(): void {
  warnedReadPaths.clear();
}

/**
 * Outcome of a strictly read-only JSON read. `missing` is normal (no file);
 * `corrupt` means the file exists but is empty or not valid JSON; `unreadable`
 * means the file exists but could not be read (permissions, EISDIR, ...).
 */
export type ReadOnlyJsonOutcome<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing' }
  | { status: 'corrupt' }
  | { status: 'unreadable' };

/**
 * Strictly read-only JSON reader for diagnostics. Never restores, renames,
 * chmods, creates, or writes anything — not the primary file, not `.bak`,
 * not `.tmp.*`. Never consults recovery candidates. Callers that need the
 * historical recovery policy must keep using `readJsonAtomicSync`.
 */
export function readJsonAtomicSyncReadOnly<T>(
  filePath: string,
  isValid?: (value: unknown) => value is T,
): ReadOnlyJsonOutcome<T> {
  let contents: string;
  try {
    contents = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    return isMissing(error) ? { status: 'missing' } : { status: 'unreadable' };
  }
  if (!contents.trim()) {
    return { status: 'corrupt' };
  }
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    return { status: 'corrupt' };
  }
  if (isValid && !isValid(value)) {
    return { status: 'corrupt' };
  }
  return { status: 'ok', value: value as T };
}

export interface CleanupOrphanedTemporariesOptions extends AtomicWriteOptions {
  /**
   * A temporary older than this (in ms) is considered orphaned and removed.
   * Defaults to 5 minutes — comfortably longer than any single write, short
   * enough to reclaim leaked files left by a process killed mid-write
   * (e.g. SIGTERM between `open` and `rename`).
   */
  maxAgeMs?: number;
  /** Injectable clock, for deterministic tests. */
  now?: () => number;
}

const warnedCleanupPaths = new Set<string>();

/**
 * Remove stale `<filePath>.tmp.*` (and legacy `<filePath>.tmp`) siblings left
 * behind in the same directory as `filePath` by a writer that never reached
 * `rename` (killed between `open` and `rename`, or a crash). Never touches
 * `filePath` itself. Intended to run once at startup for any state file
 * written through `writeFileAtomic`/`writeJsonAtomic`. Best-effort: read or
 * unlink failures on individual candidates are swallowed so one bad entry
 * never blocks the others.
 */
export async function cleanupOrphanedTemporaries(
  filePath: string,
  options: CleanupOrphanedTemporariesOptions = {},
): Promise<string[]> {
  const fileSystem = options.fileSystem ?? defaultFileSystem;
  const maxAgeMs = options.maxAgeMs ?? 5 * 60 * 1000;
  const now = options.now ?? Date.now;
  const directory = path.dirname(filePath);
  const basename = path.basename(filePath);

  let entries: string[];
  try {
    entries = await fileSystem.readdir(directory);
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const entry of entries) {
    if (entry === basename) continue; // never the target itself
    if (entry !== `${basename}.tmp` && !entry.startsWith(`${basename}.tmp.`)) continue;

    const candidate = path.join(directory, entry);
    try {
      const fileStat = await fileSystem.stat(candidate);
      if (now() - fileStat.mtimeMs < maxAgeMs) continue; // recent: may still be in flight
      await fileSystem.unlink(candidate);
      removed.push(candidate);
    } catch {
      // Best-effort: a candidate that vanished or can't be stat'd/unlinked
      // is skipped rather than aborting the whole cleanup.
    }
  }

  if (removed.length > 0 && !warnedCleanupPaths.has(filePath)) {
    warnedCleanupPaths.add(filePath);
    logger.warn(
      `Removed ${removed.length} orphaned temporary file(s) for ${filePath}`,
      { path: filePath, removed },
    );
  }

  return removed;
}

/** Reset the process-local cleanup-warning guard; intended for isolated tests. */
export function resetAtomicCleanupWarningsForTests(): void {
  warnedCleanupPaths.clear();
}
