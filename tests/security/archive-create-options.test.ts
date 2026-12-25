import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { ArchiveExecuteTool } from '../../src/tools/registry/multimodal-tools.js';

let dir: string;
let cwd: string;
const sources = ['hello.txt', '--checkpoint=1', '--checkpoint-action=exec=touch CREATED_BY_CREATE'];
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-create-'));
  cwd = process.cwd(); process.chdir(dir); initializeWorkspaceIsolation({ directory: dir });
  sources.forEach((file, i) => fs.writeFileSync(file, `content ${i}`));
});
afterEach(() => { process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true }); });
describe.skipIf(process.platform === 'win32')('archive creation treats names as data', () => {
  it('preserves a literal name starting with a dash', async () => {
    fs.writeFileSync('-dash.txt', 'literal dash');
    const result = await new ArchiveExecuteTool().execute({ operation: 'create', format: 'tar', sources: ['-dash.txt'], output_path: 'dash.tar' });
    expect(result.success, result.error).toBe(true);
    expect(execFileSync('tar', ['xOf', 'dash.tar', '--', '-dash.txt'], { encoding: 'utf8' })).toBe('literal dash');
  });
  for (const format of ['tar', 'tar.gz', 'tar.bz2', 'tar.xz']) {
    it(`creates ${format} without executing a source name and round-trips all names`, async () => {
      const output = path.join(dir, `result.${format}`);
      const result = await new ArchiveExecuteTool().execute({ operation: 'create', format, sources, output_path: output });
      expect(fs.existsSync('CREATED_BY_CREATE')).toBe(false);
      expect(result.success, result.error).toBe(true);
      const names = execFileSync('tar', ['tf', output], { encoding: 'utf8' }).trim().split('\n');
      expect(names.sort()).toEqual([...sources].sort());
      fs.mkdirSync('restored');
      execFileSync('tar', ['xf', output, '-C', 'restored']);
      sources.forEach((file, i) => expect(fs.readFileSync(path.join('restored', file), 'utf8')).toBe(`content ${i}`));
      expect(fs.existsSync('CREATED_BY_CREATE')).toBe(false);
    });
  }
});
