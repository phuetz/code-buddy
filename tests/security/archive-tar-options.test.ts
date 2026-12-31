import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ArchiveTool } from '../../src/tools/archive-tool.js';

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tar-options-'));
  cwd = process.cwd();
  process.chdir(dir); initializeWorkspaceIsolation({ directory: dir });
  fs.writeFileSync('hello.txt', 'hello');
  fs.writeFileSync('-dash.txt', 'dash');
  execFileSync('tar', ['cf', 'input.tar', '--', 'hello.txt', '-dash.txt']);
});
afterEach(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
describe('tar member options', () => {
  it('does not execute options supplied as member names', async () => {
    const result = await new ArchiveTool().extract('input.tar', {
      outputDir: path.join(dir, 'out'),
      files: ['--checkpoint=1', '--checkpoint-action=exec=touch INJECTED'],
    });
    expect(fs.existsSync('INJECTED')).toBe(false);
    expect(result.success).toBe(false);
  });
  it.skipIf(process.platform !== 'win32')('uses the Windows archiver independently of PATH', async () => {
    vi.stubEnv('PATH', dir);
    try {
      const result = await new ArchiveTool().extract('input.tar', { outputDir: path.join(dir, 'out'), overwrite: false });
      expect(result.success, result.error).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'out', 'hello.txt'), 'utf8')).toBe('hello');
    } finally { vi.unstubAllEnvs(); }
  });

  it.skipIf(process.platform !== 'win32').each(['xz', 'bz2'])('inspects and extracts %s without PATH helpers', async format => {
    const file = 'fixture.tar.' + format;
    execFileSync('tar', [format === 'xz' ? '-cJf' : '-cjf', file, 'hello.txt']);
    vi.stubEnv('PATH', dir);
    try {
      const tool = new ArchiveTool();
      const result = await tool.extract(file, { outputDir: path.join(dir, 'out') });
      expect(result.success, result.error).toBe(true);
      expect(fs.readFileSync(path.join(dir, 'out', 'hello.txt'), 'utf8')).toBe('hello');
    } finally { vi.unstubAllEnvs(); }
  });

  it.skipIf(process.platform !== 'win32').each(['xz', 'bz2'])('rejects incomplete native %s', async format => {
    const file = 'fixture.tar.' + format;
    execFileSync('tar', [format === 'xz' ? '-cJf' : '-cjf', file, 'hello.txt']);
    fs.truncateSync(file, fs.statSync(file).size - 8);
    const result = await new ArchiveTool().extract(file, { outputDir: path.join(dir, 'out') });
    expect(result.success).toBe(false);
    expect(fs.existsSync(path.join(dir, 'out', 'hello.txt'))).toBe(false);
  });

  it('refuses changed contents after inspection', async () => {
    const tool = new ArchiveTool();
    fs.writeFileSync('hello.txt', 'other');
    execFileSync('tar', ['cf', 'fixture.tar', '--', 'hello.txt', '-dash.txt']);
    expect(fs.statSync('fixture.tar').size).toBe(fs.statSync('input.tar').size);
    const ensure = tool['vfs'].ensureDir.bind(tool['vfs']);
    const swap = vi.spyOn(tool['vfs'], 'ensureDir').mockImplementationOnce(async destination => {
      await ensure(destination);
      fs.copyFileSync('fixture.tar', 'input.tar');
    });
    try {
      const result = await tool.extract('input.tar', { outputDir: path.join(dir, 'out') });
      expect(swap).toHaveBeenCalled();
      expect(result.success).toBe(false);
      expect(fs.existsSync(path.join(dir, 'out', 'hello.txt'))).toBe(false);
    } finally { swap.mockRestore(); }
  });

  it('extracts a literal member starting with a dash', async () => {
    const result = await new ArchiveTool().extract('input.tar', {
      outputDir: path.join(dir, 'out'), files: ['-dash.txt'],
    });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'out', '-dash.txt'), 'utf8')).toBe('dash');
  });
});
