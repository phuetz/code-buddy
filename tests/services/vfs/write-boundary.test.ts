import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UnifiedVfsRouter } from '../../../src/services/vfs/unified-vfs-router.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../../src/workspace/workspace-isolation.js';

let dir: string;
let workspace: string;
const vfs = UnifiedVfsRouter.Instance;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vfs-write-'));
  workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace, strictMode: true });
});
afterEach(() => {
  resetWorkspaceIsolation();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each(['text', 'buffer', 'directory', 'delegate'] as const)('guards %s writes before their effect', async kind => {
  const delegate = vi.fn(async () => {});
  for (const target of [path.join(dir, 'outside'), path.join(workspace, '.git')]) {
    const write = () => kind === 'buffer' ? vfs.writeFileBuffer(target, Buffer.from('fixture'))
      : kind === 'directory' ? vfs.ensureDir(target) : vfs.writeFile(target, 'fixture');
    await expect(kind === 'delegate' ? vfs.withTextFileDelegate({ writeTextFile: delegate }, write) : write()).rejects.toThrow();
    expect(fs.existsSync(target)).toBe(false);
  }
  expect(delegate).not.toHaveBeenCalled();
});

it('refuses a new file through an escaping symlink', async () => {
  fs.symlinkSync(dir, path.join(workspace, 'link'), 'dir');
  await expect(vfs.writeFileBuffer(path.join(workspace, 'link', 'escape'), Buffer.from('fixture'))).rejects.toThrow();
  expect(fs.existsSync(path.join(dir, 'escape'))).toBe(false);
});

it.each(['off', 'static'])('rechecks a dangling file link before creation with review %s', async mode => {
  const { TextEditorTool } = await import('../../../src/tools/text-editor.js');
  const dest = path.join(dir, 'fixture.txt');
  const link = path.join(workspace, 'link.txt');
  fs.symlinkSync(dest, link, 'file');
  const editor = new TextEditorTool();
  editor.setBaseDirectory(workspace);
  vi.stubEnv('CODEBUDDY_DIFF_REVIEW', mode);
  try {
    expect((await editor.create(link, 'marker')).success).toBe(false);
    await expect(vfs.writeFile(link, 'marker')).rejects.toThrow();
    expect(fs.existsSync(dest)).toBe(false);
  } finally {
    editor.dispose();
    vi.unstubAllEnvs();
  }
});

it('writes allowed text and binary content and creates directories', async () => {
  const dest = path.join(workspace, 'images');
  await vfs.ensureDir(dest);
  await vfs.writeFile(path.join(dest, 'a.txt'), 'bonjour');
  await vfs.writeFileBuffer(path.join(dest, 'b.png'), Buffer.from([0, 128, 255]));
  expect(fs.readFileSync(path.join(dest, 'a.txt'), 'utf8')).toBe('bonjour');
  expect(fs.readFileSync(path.join(dest, 'b.png'))).toEqual(Buffer.from([0, 128, 255]));
});

it('keeps document writes bounded when workspace isolation is disabled', async () => {
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace, enabled: false });
  const outside = path.join(dir, 'outside.txt');
  expect(vfs.resolvePath(outside, workspace, 'write').valid).toBe(false);
  await expect(vfs.writeFile(outside, 'fixture')).rejects.toThrow();
  await expect(vfs.writeFile(path.join(workspace, '.git'), 'fixture')).rejects.toThrow();
  expect(fs.existsSync(outside)).toBe(false);
  const inside = path.join(workspace, 'inside.txt');
  await vfs.writeFile(inside, 'fixture');
  expect(fs.readFileSync(inside, 'utf8')).toBe('fixture');
});
