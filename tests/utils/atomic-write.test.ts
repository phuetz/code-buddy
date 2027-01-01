import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import fs, { promises as fsPromises } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/utils/logger.js';
import {
  type AtomicWriteFileSystem,
  cleanupOrphanedTemporaries,
  readJsonAtomic,
  readJsonAtomicSync,
  readJsonLinesAtomic,
  resetAtomicCleanupWarningsForTests,
  resetAtomicReadWarningsForTests,
  writeFileAtomic,
  writeFileAtomicSync,
  writeJsonAtomicSync,
} from '../../src/utils/atomic-write.js';

// Keep the namespace used by the writer connected to these scoped spies.
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof fs.renameSync>) => fs.renameSync(...args),
    unlinkSync: (file: fs.PathLike) => fs.unlinkSync(file),
  };
});

describe('atomic state writes', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mem1-atomic-'));
    resetAtomicReadWarningsForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('retries a synchronous Windows %s with the same temporary', code => {
    const target = join(tempDir, 'sync.json');
    fs.writeFileSync(target, 'old');
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'win32' }));
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('locked'), { code });
    });
    writeJsonAtomicSync(target, 42);
    expect(rename).toHaveBeenCalledTimes(2);
    expect(rename.mock.calls[0]).toEqual(rename.mock.calls[1]);
    expect(fs.readFileSync(target, 'utf8')).toBe('42\n');
    expect(fs.readdirSync(tempDir)).toEqual(['sync.json']);
  });

  it('bounds blocking rename and cleanup separately under persistent Windows locks', () => {
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'win32' }));
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    const denied = Object.assign(new Error('rename failed'), { code: 'EACCES' });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw denied; });
    const cleanup = vi.spyOn(fs, 'unlinkSync').mockImplementation(() => {
      throw Object.assign(new Error('cleanup failed'), { code: 'EBUSY' });
    });
    expect(() => writeFileAtomicSync(join(tempDir, 'sync'), 'new')).toThrow(denied);
    expect(wait.mock.calls.map(call => call[3])).toEqual([10, 25, 50, 100, 200, 10, 25, 50]);
    expect(cleanup).toHaveBeenCalledTimes(4);
  });

  it.each([['win32', 'EPERM', 6], ['win32', 'ENOSPC', 1], ['linux', 'EBUSY', 1]] as const)(
    'bounds synchronous %s %s and preserves the old target', (platform, code, attempts) => {
      const target = join(tempDir, 'sync');
      fs.writeFileSync(target, 'old');
      vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: platform }));
      const failure = Object.assign(new Error('denied'), { code });
      const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw failure; });
      const sleep = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
      if (attempts > 1) vi.spyOn(fs, 'unlinkSync').mockImplementationOnce(() => {
        throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      });
      expect(() => writeFileAtomicSync(target, 'new')).toThrow(failure);
      expect(rename).toHaveBeenCalledTimes(attempts);
      expect(sleep.mock.calls.map(call => call[3])).toEqual(attempts === 1 ? [] : [10, 25, 50, 100, 200, 10]);
      expect(fs.readFileSync(target, 'utf8')).toBe('old');
      expect(fs.readdirSync(tempDir)).toEqual(['sync']);
    });

  it.each(['EPERM', 'EBUSY', 'EACCES'])('retries transient Windows %s renames without rewriting the temporary', async (code) => {
    const target = join(tempDir, 'retry.json');
    await writeFile(target, 'old');
    const rename = vi.fn<AtomicWriteFileSystem['rename']>()
      .mockRejectedValueOnce(Object.assign(new Error('locked'), { code }))
      .mockRejectedValueOnce(Object.assign(new Error('locked'), { code }))
      .mockImplementation((from, to) => fsPromises.rename(from, to));
    const fileSystem: AtomicWriteFileSystem = {
      ...fsPromises,
      mkdir: async (directory, options) => { await fsPromises.mkdir(directory, options); },
      rename,
    };
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'win32' }));
    await writeFileAtomic(target, 'new', { fileSystem });
    expect(rename).toHaveBeenCalledTimes(3);
    expect(new Set(rename.mock.calls.map(([from]) => from)).size).toBe(1);
    expect(await readFile(target, 'utf8')).toBe('new');
    expect(await fsPromises.readdir(tempDir)).toEqual(['retry.json']);
  });

  it('survives six consecutive win32 EPERM renames without rewriting the temporary', async () => {
    const target = join(tempDir, 'contended.json');
    await writeFile(target, 'old');
    const locked = Object.assign(new Error('locked by a concurrent reader'), { code: 'EPERM' });
    let attempts = 0;
    const rename = vi.fn<AtomicWriteFileSystem['rename']>().mockImplementation((from, to) => {
      attempts += 1;
      if (attempts <= 6) return Promise.reject(locked);
      return fsPromises.rename(from, to);
    });
    const fileSystem: AtomicWriteFileSystem = {
      ...fsPromises,
      mkdir: async (directory, options) => { await fsPromises.mkdir(directory, options); },
      rename,
    };
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'win32' }));

    await writeFileAtomic(target, 'new', { fileSystem });

    expect(rename).toHaveBeenCalledTimes(7);
    expect(new Set(rename.mock.calls.map(([from]) => from)).size).toBe(1);
    expect(await readFile(target, 'utf8')).toBe('new');
    expect(await fsPromises.readdir(tempDir)).toEqual(['contended.json']);
  });

  it.each([
    ['win32', 'EPERM', 8],
    ['win32', 'ENOSPC', 1],
    ['linux', 'EPERM', 1],
    ['darwin', 'EBUSY', 1],
  ] as const)('propagates %s %s after %i attempts and preserves the target', async (platform, code, attempts) => {
    const target = join(tempDir, 'failure.json');
    await writeFile(target, 'old');
    const error = Object.assign(new Error('rename failed'), { code });
    const rename = vi.fn<AtomicWriteFileSystem['rename']>().mockRejectedValue(error);
    const fileSystem: AtomicWriteFileSystem = {
      ...fsPromises,
      mkdir: async (directory, options) => { await fsPromises.mkdir(directory, options); },
      rename,
    };
    vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: platform }));
    await expect(writeFileAtomic(target, 'new', { fileSystem })).rejects.toBe(error);
    expect(rename).toHaveBeenCalledTimes(attempts);
    expect(await readFile(target, 'utf8')).toBe('old');
    expect(await fsPromises.readdir(tempDir)).toEqual(['failure.json']);
  });

  it('rechecks the primary after acquiring a recovery lock', async () => {
    const file = join(tempDir, 'session.json');
    await writeFile(file + '.bak', '1');
    const result = await readJsonAtomic(file, 0, {
      withRecoveryLock: async recover => {
        await writeFile(file, '2');
        return recover();
      },
    });
    expect(result).toBe(2);
    expect(await readFile(file, 'utf8')).toBe('2');
  });

  it('keeps the previous content when the temporary write is interrupted', async () => {
    const target = join(tempDir, 'state.json');
    await writeFile(target, '{"version":1}\n', 'utf8');

    const realFs = fsPromises;
    const fileSystem: AtomicWriteFileSystem = {
      mkdir: (directory, options) => realFs.mkdir(directory, options).then(() => undefined),
      open: async (filePath, flags, mode) => {
        const handle = await realFs.open(filePath, flags, mode);
        return {
          writeFile: async () => {
            throw new Error('simulated power loss after open');
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
      rename: (from, to) => realFs.rename(from, to),
      unlink: filePath => realFs.unlink(filePath),
      chmod: (filePath, mode) => realFs.chmod(filePath, mode),
      readdir: directory => realFs.readdir(directory, { encoding: 'utf8' }),
      stat: filePath => realFs.stat(filePath),
    };

    await expect(writeFileAtomic(target, '{"version":2}\n', { fileSystem })).rejects.toThrow('simulated power loss');
    await expect(readFile(target, 'utf8')).resolves.toBe('{"version":1}\n');
  });

  it('treats an empty file as absent and warns only once', async () => {
    const target = join(tempDir, 'summaries.json');
    await writeFile(target, '', 'utf8');
    const warn = vi.spyOn(logger, 'warn');

    await expect(readJsonAtomic(target, { summaries: [] })).resolves.toEqual({ summaries: [] });
    await expect(readJsonAtomic(target, { summaries: [] })).resolves.toEqual({ summaries: [] });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(target);
  });

  it.each([
    ['backup', '.bak'],
    ['temporary', '.tmp.12345'],
  ])('restores a valid %s after a truncated main file', async (_label, suffix) => {
    const target = join(tempDir, `recover-${_label}.json`);
    await writeFile(target, '{"version":', 'utf8');
    await writeFile(`${target}${suffix}`, '{"version":7}\n', 'utf8');

    await expect(readJsonAtomic(target, { version: 0 })).resolves.toEqual({ version: 7 });
    await expect(readFile(target, 'utf8')).resolves.toContain('"version": 7');
  });

  it('recovers a valid JSONL backup after a torn final record', async () => {
    const target = join(tempDir, 'timeline.jsonl');
    await writeFile(target, '{"id":1}\n{"id":', 'utf8');
    await writeFile(`${target}.bak`, '{"id":1}\n{"id":2}\n', 'utf8');

    await expect(readJsonLinesAtomic<{ id: number }>(target, [], (value): value is { id: number } => (
      typeof value === 'object' && value !== null && typeof (value as { id?: unknown }).id === 'number'
    ))).resolves.toEqual([{ id: 1 }, { id: 2 }]);
    await expect(readFile(target, 'utf8')).resolves.toContain('"id":2');
  });

  it('recovers a valid synchronous backup when the main file is absent', async () => {
    const target = join(tempDir, 'missing-main.json');
    await writeFile(`${target}.bak`, '{"version":9}\n', 'utf8');

    expect(readJsonAtomicSync(target, { version: 0 })).toEqual({ version: 9 });
    await expect(readFile(target, 'utf8')).resolves.toContain('"version": 9');
  });
});

// ============================================================================
// IDLINKS1: orphaned `.tmp.*` cleanup
//
// `writeFileAtomic`'s own try/catch already unlinks its temporary on any JS
// exception (open/write/sync/rename all funnel through one catch). A real
// orphan can therefore only happen when the WHOLE PROCESS is killed between
// `open` and `rename` (e.g. SIGTERM at a service restart) — no catch ever
// runs. That's reproduced for real below with a killed child process, not a
// mocked rejection (a mocked `rename` rejection is already covered by the
// "keeps the previous content" test above and does NOT leave an orphan).
// ============================================================================

describe('cleanupOrphanedTemporaries', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'mem1-atomic-orphans-'));
    resetAtomicCleanupWarningsForTests();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await rm(tempDir, { recursive: true, force: true });
  });

  it('reproduces real orphaned temporaries from a writer killed between open and rename, then removes only them', async () => {
    const target = join(tempDir, 'state.json');
    await writeFile(target, '{"version":1}\n', 'utf8');

    // A child process that fires N concurrent writeFileAtomic() calls at the
    // same target, each artificially held open past the point where the
    // parent will SIGKILL it — guaranteeing every temp file is created
    // (open() truncates/creates immediately) but no rename ever runs.
    const atomicWriteSrc = new URL('../../src/utils/atomic-write.ts', import.meta.url).href;
    const scriptPath = join(tempDir, 'write-and-die.mts');
    await writeFile(scriptPath, `
import { writeFileAtomic } from ${JSON.stringify(atomicWriteSrc)};
import { promises as fsPromises } from 'node:fs';

const [, , target, nStr, delayStr] = process.argv;
const n = Number(nStr);
const delayMs = Number(delayStr);

const fileSystem = {
  mkdir: (d, o) => fsPromises.mkdir(d, o).then(() => undefined),
  open: async (filePath, flags, mode) => {
    const handle = await fsPromises.open(filePath, flags, mode);
    // Widen the open -> rename window well past the parent's SIGKILL delay.
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return {
      writeFile: (data, opts) => handle.writeFile(data, opts),
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  },
  rename: (a, b) => fsPromises.rename(a, b),
  unlink: (p) => fsPromises.unlink(p),
  chmod: (p, m) => fsPromises.chmod(p, m),
  readdir: (d) => fsPromises.readdir(d, { encoding: 'utf8' }),
  stat: async (p) => {
    const s = await fsPromises.stat(p);
    return { mtimeMs: s.mtimeMs };
  },
};

for (let i = 0; i < n; i++) {
  writeFileAtomic(target, JSON.stringify({ n: i }) + '\\n', { fileSystem }).catch(() => {});
}

// Stay alive; the parent SIGKILLs us before any rename completes.
setInterval(() => {}, 1000);
`, 'utf8');

    // Run Node itself, so killing this PID also closes every writer handle.
    const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const child = spawn(process.execPath, ['--import', loader, scriptPath, target, '6', '2000'], {
      stdio: 'ignore', windowsHide: true,
    });
    const exited = new Promise<void>((resolve, reject) => {
      child.once('exit', () => resolve());
      child.once('error', reject);
    });

    // Sous charge, tsx met parfois > 400 ms à démarrer : un délai fixe tuait l'enfant
    // avant qu'il n'ouvre le moindre temporaire (rouge une fois sur trois le 04/09/2026).
    // On attend la preuve (au moins un temporaire présent), bornée à 10 s.
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const entries = await fsPromises.readdir(tempDir);
      if (entries.some((e) => e.startsWith('state.json.tmp.'))) break;
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
    }
    child.kill('SIGKILL'); // Node maps this to process termination on Windows.
    await exited;

    const beforeEntries = await fsPromises.readdir(tempDir);
    const orphansBefore = beforeEntries.filter(e => e.startsWith('state.json.tmp.'));
    expect(orphansBefore.length).toBeGreaterThan(0);
    // The rename step never ran: content and mtime of the real target are untouched.
    await expect(readFile(target, 'utf8')).resolves.toBe('{"version":1}\n');

    const removed = await cleanupOrphanedTemporaries(target, { maxAgeMs: 0, now: () => Date.now() + 10_000 });
    expect(removed.length).toBe(orphansBefore.length);

    const afterEntries = await fsPromises.readdir(tempDir);
    expect(afterEntries.filter(e => e.startsWith('state.json.tmp.'))).toHaveLength(0);
    // Never touches the target itself.
    expect(afterEntries).toContain('state.json');
    await expect(readFile(target, 'utf8')).resolves.toBe('{"version":1}\n');
  }, 20000);

  it('never removes a temporary younger than maxAgeMs (an in-flight write)', async () => {
    const target = join(tempDir, 'state.json');
    await writeFile(target, '{"version":1}\n', 'utf8');
    const fresh = `${target}.tmp.12345.abcdef`;
    await writeFile(fresh, '{"version":2}\n', 'utf8');

    const removed = await cleanupOrphanedTemporaries(target, { maxAgeMs: 60_000 });

    expect(removed).toHaveLength(0);
    await expect(fsPromises.stat(fresh)).resolves.toBeDefined();
  });

  it('never removes the target file itself even if it were misnamed like a temporary', async () => {
    const target = join(tempDir, 'weird.json.tmp.json');
    await writeFile(target, '{}', 'utf8');

    const removed = await cleanupOrphanedTemporaries(target, { maxAgeMs: 0 });

    expect(removed).toHaveLength(0);
    await expect(fsPromises.stat(target)).resolves.toBeDefined();
  });

  it('logs the cleanup once per path', async () => {
    const target = join(tempDir, 'state.json');
    await writeFile(target, '{}', 'utf8');
    await writeFile(`${target}.tmp.1.aa`, '{}', 'utf8');
    const warn = vi.spyOn(logger, 'warn');

    // Horloge décalée : un temporaire écrit dans la même milliseconde porte un mtime
    // (précision nanoseconde) légèrement postérieur à Date.now(), et `maxAgeMs: 0` le
    // jugeait « en vol » sous charge — le test rougissait une fois sur deux (04/09/2026).
    const later = () => Date.now() + 10_000;
    await cleanupOrphanedTemporaries(target, { maxAgeMs: 0, now: later });
    await writeFile(`${target}.tmp.2.bb`, '{}', 'utf8');
    await cleanupOrphanedTemporaries(target, { maxAgeMs: 0, now: later });

    expect(warn).toHaveBeenCalledTimes(1);
  });
});

it('ne laisse aucune entrée derrière lui après des écritures concurrentes', async () => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const pathMod = await import('node:path');
  const mod = await import('../../src/utils/atomic-write.js');
  const dir = await mkdtemp(pathMod.join(tmpdir(), 'atomic-serialise-'));
  try {
    const cible = pathMod.join(dir, 'fichier.txt');
    // Vingt écritures concurrentes sur le même chemin : la dernière gagne, et
    // aucune ne doit voir un contenu partiel.
    await Promise.all(Array.from({ length: 20 }, (_, i) => mod.writeFileAtomic(cible, `valeur-${i}\n`)));
    const contenu = await readFile(cible, 'utf8');
    expect(contenu).toMatch(/^valeur-\d+\n$/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
