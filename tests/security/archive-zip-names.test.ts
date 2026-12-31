import { directoryLink } from '../setup/platform-fixtures.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import JSZip from 'jszip';
import { ArchiveTool } from '../../src/tools/archive-tool.js';
let root: string; let cwd: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'zip-names-'));
  fs.mkdirSync(path.join(root, 'outside')); fs.mkdirSync(path.join(root, 'ws'));
  cwd = process.cwd(); process.chdir(path.join(root, 'ws'));
});
afterEach(() => { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
async function zip(name: string, text: string) {
  const zip = new JSZip(); zip.file(name, text, { createFolders: false });
  fs.writeFileSync('input.zip', await zip.generateAsync({ type: 'nodebuffer' }));
}
describe('ZIP names — contre-revue Argon N-02', () => {
  for (const selected of [false, true]) {
    it(`blocks escape\\backslash_pwn.txt via symlink, selected=${selected}`, async () => {
      fs.symlinkSync(path.join(root, 'outside'), 'escape', directoryLink); const name = 'escape\\backslash_pwn.txt'; await zip(name, 'ESCAPED_VIA_ZIP_BACKSLASH');
      const result = await new ArchiveTool().extract('input.zip', { outputDir: process.cwd(), files: selected ? [name] : undefined });
      expect(fs.existsSync(path.join(root, 'outside/backslash_pwn.txt'))).toBe(false); expect(result.success).toBe(false);
    });
    it(`blocks hooklink\\post-checkout via symlink, selected=${selected}`, async () => {
      fs.mkdirSync('.git/hooks', { recursive: true }); fs.symlinkSync(path.resolve('.git/hooks'), 'hooklink', directoryLink); const name = 'hooklink\\post-checkout'; await zip(name, 'hook');
      const result = await new ArchiveTool().extract('input.zip', { outputDir: process.cwd(), files: selected ? [name] : undefined });
      expect(fs.existsSync('.git/hooks/post-checkout')).toBe(false); expect(result.success).toBe(false);
    });
  }
  it('refuses listing sub\\codex-auth.json', async () => {
    await zip('sub\\codex-auth.json', 'SYNTHETIC_SECRET'); expect((await new ArchiveTool().list('input.zip')).success).toBe(false);
  });
  for (const mode of ['full', 'selected', 'flattened']) {
    it(`refuses extracting sub\\codex-auth.json in ${mode} mode`, async () => {
      const name = 'sub\\codex-auth.json'; await zip(name, 'SYNTHETIC_SECRET');
      const result = await new ArchiveTool().extract('input.zip', { outputDir: path.resolve('out'), files: mode === 'selected' ? [name] : undefined, preservePaths: mode === 'flattened' ? false : true });
      expect(result.success).toBe(false); expect(fs.existsSync('out/sub/codex-auth.json')).toBe(false); expect(fs.existsSync('out/codex-auth.json')).toBe(false);
    });
  }
  it('returns the real flattened paths in data.files', async () => {
    await zip('folder/note.txt', 'ordinary'); const result = await new ArchiveTool().extract('input.zip', { outputDir: path.resolve('out'), preservePaths: false });
    expect(result.output).toContain('note.txt');
    expect(result.success, result.error).toBe(true); expect(result.data).toMatchObject({ files: ['note.txt'] }); expect(fs.readFileSync('out/note.txt', 'utf8')).toBe('ordinary');
  });
});
