import { missingCompressor } from '../helpers/archive-programs.js';
import { canCreateSymlink, directoryLink } from '../setup/platform-fixtures.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import AdmZip from 'adm-zip';
import { ArchiveTool } from '../../src/tools/archive-tool.js';

let root: string;
let work: string;
let outside: string;
let cwd: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-write-'));
  work = path.join(root, 'work'); outside = path.join(root, 'outside');
  fs.mkdirSync(work); fs.mkdirSync(outside);
  cwd = process.cwd(); process.chdir(work); initializeWorkspaceIsolation({ directory: work });
  fs.writeFileSync('source.txt', 'safe');
});
afterEach(() => { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
function zip(member: string) {
  const archive = new AdmZip(); archive.addFile(member, Buffer.from('payload'));
  archive.writeZip('input.zip');
}
describe('archive write boundaries', () => {
  for (const member of ['.git/hooks/post-checkout', '.codebuddy/hooks.json', '.codebuddy/settings.json']) {
    it(`refuses extraction over ${member}`, async () => {
      zip(member);
      expect((await new ArchiveTool().extract('input.zip', { outputDir: work })).success).toBe(false);
      expect(fs.existsSync(member)).toBe(false);
    });
    it(`refuses creation over ${member}`, async () => {
      fs.mkdirSync(path.dirname(member), { recursive: true });
      expect((await new ArchiveTool().create(['source.txt'], { outputPath: member })).success).toBe(false);
      expect(fs.existsSync(member)).toBe(false);
    });
  }
  it('refuses an absolute destination through a link to the workspace itself', async () => {
    const alias = path.join(root, 'alias');
    fs.symlinkSync(work, alias, directoryLink);
    const result = await new ArchiveTool().create(['source.txt'], { outputPath: path.join(alias, 'out.zip') });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Archive output refused: .*outside (?:the )?workspace/);
    expect(fs.readdirSync(work)).toEqual(['source.txt']);
  });
  it('refuses creation outside the workspace', async () => {
    const output = path.join(outside, 'leak.zip');
    expect((await new ArchiveTool().create(['source.txt'], { outputPath: output })).success).toBe(false);
    expect(fs.existsSync(output)).toBe(false);
  });
  it('refuses ZIP extraction through an existing directory symlink', async () => {
    fs.symlinkSync(outside, 'escape', directoryLink); zip('escape/payload.txt');
    expect((await new ArchiveTool().extract('input.zip', { outputDir: work })).success).toBe(false);
    expect(fs.existsSync(path.join(outside, 'payload.txt'))).toBe(false);
  });
  it('refuses creation through an output symlink', async () => {
    fs.symlinkSync(outside, 'escape', directoryLink);
    const output = path.join(work, 'escape', 'leak.zip');
    expect((await new ArchiveTool().create(['source.txt'], { outputPath: output })).success).toBe(false);
    expect(fs.existsSync(path.join(outside, 'leak.zip'))).toBe(false);
  });
  for (const linkType of ['symbolic', 'hard']) {
    it.skipIf(linkType === 'symbolic' && !canCreateSymlink('dir'))(`refuses TAR ${linkType} links before extraction`, async () => {
      if (linkType === 'symbolic') fs.symlinkSync(outside, 'escape', 'dir');
      else fs.linkSync('source.txt', 'escape');
      execFileSync('tar', ['cf', 'input.tar', 'source.txt', 'escape']);
      fs.unlinkSync('escape');
      const output = path.join(work, 'out');
      expect((await new ArchiveTool().extract('input.tar', { outputDir: output })).success).toBe(false);
      expect(fs.existsSync(path.join(output, 'escape'))).toBe(false);
    });
  }
  for (const [extension, flag] of [['tar.gz', 'z'], ['tar.bz2', 'j'], ['tar.xz', 'J']]) {
    it(`extracts normal ${extension} with metadata checks`, async (ctx) => {
      const missing = missingCompressor(extension);
      if (missing) ctx.skip(missing);
      execFileSync('tar', [`c${flag}f`, `input.${extension}`, 'source.txt']);
      expect((await new ArchiveTool().extract(`input.${extension}`, { outputDir: path.join(work, 'out') })).success).toBe(true);
      expect(fs.readFileSync('out/source.txt', 'utf8')).toBe('safe');
    });
  }
  it('checks actual TAR paths even when preservePaths is false', async () => {
    fs.mkdirSync('.git/hooks', { recursive: true }); fs.writeFileSync('.git/hooks/probe', 'payload');
    execFileSync('tar', ['cf', 'input.tar', '.git/hooks/probe']); fs.unlinkSync('.git/hooks/probe');
    expect((await new ArchiveTool().extract('input.tar', { outputDir: work, preservePaths: false })).success).toBe(false);
    expect(fs.existsSync('.git/hooks/probe')).toBe(false);
  });
  it('creates a missing ZIP parent and allows extraction', async () => {
    const tool = new ArchiveTool();
    const output = path.join('archives', 'new', 'safe.zip');
    expect((await tool.create(['source.txt'], { outputPath: output })).success).toBe(true);
    expect((await tool.extract(output, { outputDir: path.join(work, 'out') })).success).toBe(true);
    expect(fs.readFileSync('out/source.txt', 'utf8')).toBe('safe');
  });
  it('creates a missing TAR parent and allows extraction', async () => {
    const tool = new ArchiveTool();
    const output = path.join('archives', 'new', 'safe.tar.gz');
    expect((await tool.create(['source.txt'], { format: 'tar.gz', outputPath: output })).success).toBe(true);
    expect((await tool.extract(output, { outputDir: path.join(work, 'out') })).success).toBe(true);
    expect(fs.readFileSync('out/source.txt', 'utf8')).toBe('safe');
  });
});
