import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
describe.skipIf(process.platform === 'win32')('tar member options', () => {
  it('does not execute options supplied as member names', async () => {
    const result = await new ArchiveTool().extract('input.tar', {
      outputDir: path.join(dir, 'out'),
      files: ['--checkpoint=1', '--checkpoint-action=exec=touch INJECTED'],
    });
    expect(fs.existsSync('INJECTED')).toBe(false);
    expect(result.success).toBe(false);
  });
  it('extracts a literal member starting with a dash', async () => {
    const result = await new ArchiveTool().extract('input.tar', {
      outputDir: path.join(dir, 'out'), files: ['-dash.txt'],
    });
    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'out', '-dash.txt'), 'utf8')).toBe('dash');
  });
});
