import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ArchiveTool } from '../../src/tools/archive-tool.js';
import { ArchiveExecuteTool } from '../../src/tools/registry/multimodal-tools.js';
import { logger } from '../../src/utils/logger.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

let dir: string;
let cwd: string;
const text = 'compressible line\n'.repeat(4000);
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-options-'));
  cwd = process.cwd(); process.chdir(dir); initializeWorkspaceIsolation({ directory: dir });
  fs.mkdirSync('proj/private', { recursive: true });
  fs.mkdirSync('proj/src');
  fs.writeFileSync('proj/keep.txt', text);
  fs.writeFileSync('proj/private/note.txt', 'hidden');
  fs.writeFileSync('proj/src/a.bak', 'hidden');
  fs.writeFileSync('proj/src/-dash.txt', 'dash');
});
afterEach(() => {
  vi.unstubAllEnvs(); vi.restoreAllMocks();
  process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true });
});

const formats = ['zip', 'tar', 'tar.gz', 'tar.bz2', 'tar.xz'] as const;
function files(archive: string): string[] {
  const names = archive.endsWith('.zip')
    ? new AdmZip(archive).getEntries().map((e) => e.entryName)
    : execFileSync('tar', ['tf', archive], { encoding: 'utf8' }).replace(/\r?\n$/, '').split(/\r?\n/);
  return names.filter((n) => !n.endsWith('/')).sort();
}

describe('archive creation honours its options', () => {
  for (const format of formats) {
    it(`leaves excluded files out of ${format}`, async () => {
      const out = path.join(dir, `out.${format}`);
      const result = await new ArchiveTool().create(['proj'], { format, outputPath: out, excludePatterns: ['private/*', '*.bak'] });
      expect(result.success, result.error).toBe(true);
      expect(files(out)).toEqual(['proj/keep.txt', 'proj/src/-dash.txt']);
    });

    it(`excludes a source folder or a path under it from ${format}`, async () => {
      const out = path.join(dir, `out.${format}`);
      const run = async (sources: string[], pattern: string) => {
        const result = await new ArchiveTool().create(sources, { format, outputPath: out, excludePatterns: [pattern] });
        expect(result.success, result.error).toBe(true);
        return files(out);
      };
      expect(await run(['proj/private', 'proj/src'], 'private')).toEqual(['src/-dash.txt', 'src/a.bak']);
      expect(await run(['proj'], 'proj/private/*')).toEqual(['proj/keep.txt', 'proj/src/-dash.txt', 'proj/src/a.bak']);
    });

    it(`refuses a password for ${format} instead of writing an open archive`, async () => {
      const out = path.join(dir, `out.${format}`);
      const spies = (['info', 'warn', 'error', 'debug'] as const).map((k) => vi.spyOn(logger, k));
      const result = await new ArchiveTool().create(['proj'], { format, outputPath: out, password: 'hunter2-fixture' });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/password/i);
      expect(result.error).not.toContain('hunter2-fixture');
      expect(fs.existsSync(out)).toBe(false);
      expect(JSON.stringify(spies.flatMap((s) => s.mock.calls))).not.toContain('hunter2-fixture');
    });
  }

  it('refuses when ARCHIVE_PASSWORD is set', async () => {
    vi.stubEnv('ARCHIVE_PASSWORD', 'hunter2-fixture');
    const result = await new ArchiveTool().create(['proj'], { outputPath: path.join(dir, 'out.zip') });
    expect(result.success).toBe(false);
    expect(result.error).toContain('ARCHIVE_PASSWORD');
  });

  it('passes the password of the registered tool through to the refusal', async () => {
    const out = path.join(dir, 'out.zip');
    const result = await new ArchiveExecuteTool().execute({ operation: 'create', sources: ['proj'], output_path: out, password: 'hunter2-fixture' });
    expect(result.success).toBe(false);
    expect(fs.existsSync(out)).toBe(false);
  });

  for (const format of ['zip', 'tar.gz', 'tar.bz2', 'tar.xz'] as const) {
    it(`applies the compression level to ${format}`, async () => {
      const sizes: number[] = [];
      for (const level of format === 'tar.bz2' ? [1, 9] : [0, 9]) {
        fs.writeFileSync('big.txt', Array.from({ length: 60000 }, (_v, i) => `line ${i % 977} ${(i * 7919) % 10007}\n`).join(''));
        const out = path.join(dir, `l${level}.${format}`);
        const result = await new ArchiveTool().create(['big.txt'], { format, outputPath: out, compressionLevel: level });
        expect(result.success, result.error).toBe(true);
        expect(files(out)).toEqual(['big.txt']);
        sizes.push(fs.statSync(out).size);
      }
      expect(sizes[0]).toBeGreaterThan(sizes[1]!);
    });
  }

  it('refuses levels a format cannot apply', async () => {
    for (const [format, compressionLevel] of [['tar', 5], ['tar.bz2', 0]] as const) {
      const result = await new ArchiveTool().create(['proj'], { format, compressionLevel, outputPath: path.join(dir, `no.${format}`) });
      expect(result.success, format).toBe(false);
    }
  });
});
