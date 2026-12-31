/** A creation that fails leaves the archive of the same name untouched. */
import { once } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveTool } from '../../src/tools/archive-tool.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-previous-'));
  cwd = process.cwd(); process.chdir(dir); initializeWorkspaceIsolation({ directory: dir });
  fs.mkdirSync('proj');
  fs.writeFileSync('proj/keep.txt', 'text');
});
afterEach(() => {
  process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true });
});

// chmod(000) cannot deny a read on Windows. Hold the source open without
// sharing, and wait for confirmation before starting the real tar process.
async function withUnreadableSource(run: () => Promise<void>) {
  if (process.platform !== 'win32') {
    fs.writeFileSync('proj/locked.txt', 'x', { mode: 0o000 });
    return run();
  }
  // A read-only file cannot be opened for writing, so keep the default mode here.
  fs.writeFileSync('proj/locked.txt', 'x');
  const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
    "$ErrorActionPreference = 'Stop'",
    // An elevated session reads through a handle opened for reading only.
    "$f = [IO.File]::Open($env:LOCK_SOURCE, 'Open', 'ReadWrite', 'None')",
    // A PowerShell CLI can see EOF on Console.In before the parent starts tar.
    "try { [Console]::WriteLine('locked'); [Threading.Thread]::Sleep(60000) } finally { $f.Dispose() }",
  ].join('; ')], {
    windowsHide: true,
    env: { ...process.env, LOCK_SOURCE: path.resolve('proj/locked.txt') },
  });
  const closed = once(lock, 'close');
  try {
    const [ready] = await Promise.race([once(lock.stdout, 'data'), closed]);
    expect(String(ready).trim()).toBe('locked');
    expect(() => fs.readFileSync('proj/locked.txt')).toThrow();
    await run();
  } finally {
    lock.kill();
    await closed;
  }
}

describe('archive creation over an existing archive', () => {
  for (const format of ['tar', 'tar.gz', 'tar.bz2', 'tar.xz'] as const) {
    for (const compressionLevel of format === 'tar' ? [undefined] : [undefined, 6]) {
      // A uid of zero can read a mode-000 file.
      it.skipIf(process.getuid?.() === 0)(`keeps it when ${format} level ${compressionLevel} fails`, async () => {
        fs.writeFileSync('out.bin', 'previous archive');
        await withUnreadableSource(async () => {
          const result = await new ArchiveTool().create(['proj'], { format, compressionLevel, outputPath: 'out.bin' });
          expect(result.success).toBe(false);
        });
        expect(fs.readFileSync('out.bin', 'utf8')).toBe('previous archive');
        expect(fs.readdirSync('.').sort()).toEqual(['out.bin', 'proj']);
      });
    }
  }

  it('replaces it on success, keeps its mode, and does not archive the previous one', async () => {
    fs.writeFileSync('proj/out.tar.gz', 'previous archive', { mode: 0o600 });
    const result = await new ArchiveTool().create(['proj'], { format: 'tar.gz', outputPath: 'proj/out.tar.gz' });
    expect(result.success).toBe(true);
    expect(execFileSync('tar', ['tf', 'proj/out.tar.gz'], { encoding: 'utf8' }).trimEnd().split(/\r?\n/).sort())
      .toEqual(['proj/', 'proj/keep.txt']);
    if (process.platform !== 'win32') expect(fs.statSync('proj/out.tar.gz').mode & 0o777).toBe(0o600);
    expect(fs.readdirSync('proj').sort()).toEqual(['keep.txt', 'out.tar.gz']);
  });

  it('writes inside the folder it archives, every time', async () => {
    for (let run = 0; run < 40; run += 1) {
      const result = await new ArchiveTool().create(['proj'], {
        format: run % 2 ? 'tar.gz' : 'tar.xz', outputPath: 'proj/out',
        ...(run % 3 ? {} : { compressionLevel: 1 }),
      });
      expect(result.success, `run ${run}: ${result.error}`).toBe(true);
    }
  });

  it('does not put the previous ZIP inside the new one', async () => {
    for (const compressionLevel of [undefined, 6, undefined]) {
      const result = await new ArchiveTool().create(['proj'], { format: 'zip', outputPath: 'proj/out.zip', compressionLevel });
      expect(result.success, result.error).toBe(true);
    }
    expect(new AdmZip('proj/out.zip').getEntries().map((entry) => entry.entryName).filter((name) => name.endsWith('.zip'))).toEqual([]);
  });

  it('treats an output named like a parent reference as inside the folder', async () => {
    for (let run = 0; run < 3; run += 1) {
      const result = await new ArchiveTool().create(['proj'], { format: 'tar', outputPath: 'proj/..backup.tar' });
      expect(result.success, result.error).toBe(true);
    }
    expect(execFileSync('tar', ['tf', 'proj/..backup.tar'], { encoding: 'utf8' })).not.toContain('backup');
  });
});
