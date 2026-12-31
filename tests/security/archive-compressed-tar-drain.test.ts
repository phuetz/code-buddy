import { missingCompressor } from '../helpers/archive-programs.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveTool } from '../../src/tools/archive-tool.js';

describe('listing a compressed TAR reads the whole stream', () => {
  const origin = process.cwd();
  // One workspace for the whole file: the isolation keeps the first directory it saw.
  let root: string;
  let work: string;
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tar-drain-')));
    process.chdir(root);
  });
  afterAll(() => {
    process.chdir(origin);
    fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(() => {
    work = fs.mkdtempSync(path.join(root, 'case-'));
    fs.writeFileSync(path.join(work, 'source.txt'), 'safe');
    execFileSync('tar', ['cf', 'input.tar', 'source.txt'], { cwd: work });
    // Padding after the end-of-archive marker: the parser stops long before it.
    fs.appendFileSync(path.join(work, 'input.tar'), Buffer.alloc(4 * 1024 * 1024));
  });

  for (const [extension, compressor] of [['tar.xz', 'xz'], ['tar.bz2', 'bzip2'], ['tar.gz', 'gzip'], ['tgz', 'gzip']] as const) {
    const archive = () => path.join(work, `input.${extension}`);
    const compress = () => fs.writeFileSync(archive(), compressor === 'gzip'
      ? gzipSync(fs.readFileSync(path.join(work, 'input.tar')))
      : execFileSync(compressor, ['-c', 'input.tar'], { cwd: work, maxBuffer: 16 * 1024 * 1024 }));
    const extract = () => new ArchiveTool().extract(archive(), { outputDir: path.join(work, 'out') });

    it(`extracts a valid ${extension} whose compressor still has output to send`, async (ctx) => {
      const missing = missingCompressor(extension);
      if (missing) ctx.skip(missing);
      compress();
      const listing = await new ArchiveTool().list(archive());
      expect(listing.success, listing.error).toBe(true);
      const result = await extract();
      expect(result.error ?? '', result.error).toBe('');
      expect(fs.readFileSync(path.join(work, 'out/source.txt'), 'utf8')).toBe('safe');
    });

    it(`still refuses a truncated ${extension}`, async (ctx) => {
      const missing = missingCompressor(extension);
      if (missing) ctx.skip(missing);
      compress();
      fs.truncateSync(archive(), fs.statSync(archive()).size - 8);
      const listing = await new ArchiveTool().list(archive());
      expect(listing.success).toBe(false);
      expect(listing.error).toContain('TAR inspection or extraction failed');
      const result = await extract();
      expect(result.success).toBe(false);
      expect(fs.existsSync(path.join(work, 'out/source.txt'))).toBe(false);
    });
  }
});
