import { canCreateSymlink } from '../setup/platform-fixtures.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { ArchiveTool } from '../../src/tools/archive-tool.js';
let root: string; let cwd: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-source-')); fs.mkdirSync(path.join(root, 'ws')); fs.writeFileSync(path.join(root, 'outside.json'), '{"iban":"FR76_OUTSIDE_WORKSPACE"}'); cwd = process.cwd(); process.chdir(path.join(root, 'ws')); initializeWorkspaceIsolation({ directory: path.join(root, 'ws') }); });
afterEach(() => { process.chdir(cwd); fs.rmSync(root, { recursive: true, force: true }); });
for (const format of ['zip', 'tar'] as const) {
  it(`refuses the exact outside JSON source with ${format}`, async () => {
    const result = await new ArchiveTool().create([path.join(root, 'outside.json')], { outputPath: `leak.${format}`, format });
    expect(fs.existsSync(`leak.${format}`)).toBe(false); expect(result.success).toBe(false);
  });
  for (const nested of [false, true]) {
    it.skipIf(!canCreateSymlink())(`refuses outside source symlink, nested=${nested}, ${format}`, async () => {
      fs.mkdirSync('folder'); const name = nested ? 'folder/alias.json' : 'alias.json'; fs.symlinkSync(path.join(root, 'outside.json'), name);
      const result = await new ArchiveTool().create([nested ? 'folder' : name], { outputPath: `leak.${format}`, format });
      expect(fs.existsSync(`leak.${format}`)).toBe(false); expect(result.success).toBe(false);
    });
  }
  it(`allows normal workspace sources with ${format}`, async () => {
    fs.writeFileSync('safe.txt', 'safe'); expect((await new ArchiveTool().create(['safe.txt'], { outputPath: `safe.${format}`, format })).success).toBe(true);
  });
}
