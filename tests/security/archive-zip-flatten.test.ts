import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import AdmZip from 'adm-zip';
import { ArchiveTool } from '../../src/tools/archive-tool.js';

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-flatten-'));
  cwd = process.cwd(); process.chdir(dir); initializeWorkspaceIsolation({ directory: dir });
});
afterEach(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
describe('ZIP flattened destinations', () => {
  for (const selected of [false, true]) {
    for (const member of ['.git/hooks/post-checkout', '.codebuddy/hooks.json', '.codebuddy/settings.json']) {
      it(`extracts ${member} only as a basename, selection=${selected}`, async () => {
        const zip = new AdmZip();
        zip.addFile(`${path.posix.dirname(member)}/`, Buffer.alloc(0));
        zip.addFile(member, Buffer.from('payload')); zip.writeZip('input.zip');
        const outputDir = path.join(dir, 'flat');
        const result = await new ArchiveTool().extract('input.zip', { outputDir, preservePaths: false, files: selected ? [member] : undefined });
        expect(result.success, result.error).toBe(true);
        expect(fs.existsSync(path.join(outputDir, member))).toBe(false);
        expect(fs.readFileSync(path.join(outputDir, path.basename(member)), 'utf8')).toBe('payload');
        expect(fs.readdirSync(outputDir)).toEqual([path.basename(member)]);
      });
    }
    it(`preserves existing files when overwrite=false, selection=${selected}`, async () => {
      const zip = new AdmZip(); zip.addFile('nested/report.txt', Buffer.from('new')); zip.writeZip('input.zip');
      const outputDir = path.join(dir, 'flat'); fs.mkdirSync(outputDir); fs.writeFileSync(path.join(outputDir, 'report.txt'), 'old');
      const result = await new ArchiveTool().extract('input.zip', { outputDir, preservePaths: false, overwrite: false, files: selected ? ['nested/report.txt'] : undefined });
      expect(result.success).toBe(false);
      expect(fs.readFileSync(path.join(outputDir, 'report.txt'), 'utf8')).toBe('old');
      expect(fs.existsSync(path.join(outputDir, 'nested'))).toBe(false);
    });
    it.skipIf(!canCreateSymlink())(`refuses a flattened destination symlink, selection=${selected}`, async () => {
      const zip = new AdmZip(); zip.addFile('nested/report.txt', Buffer.from('new')); zip.writeZip('input.zip');
      const outputDir = path.join(dir, 'flat'); fs.mkdirSync(outputDir);
      fs.writeFileSync('outside.txt', 'old'); fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(outputDir, 'report.txt'));
      const result = await new ArchiveTool().extract('input.zip', { outputDir, preservePaths: false, files: selected ? ['nested/report.txt'] : undefined });
      expect(result.success).toBe(false); expect(fs.readFileSync('outside.txt', 'utf8')).toBe('old');
    });
  }
});

it('filters the names returned after extraction without renaming files', async () => {
  const zip = new AdmZip();
  const file = 'token=fixture-marker.txt';
  zip.addFile(file, Buffer.from('ordinary'));
  zip.writeZip('input.zip');
  const outputDir = path.join(dir, 'flat');
  const result = await new ArchiveTool().extract('input.zip', { outputDir });
  expect(result.success, result.error).toBe(true);
  expect(fs.existsSync(path.join(outputDir, file))).toBe(true);
  expect(JSON.stringify(result)).not.toContain('fixture-marker');
});
