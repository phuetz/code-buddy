import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DocumentTool } from '../../src/tools/document-tool.js';
import { UnifiedVfsRouter } from '../../src/services/vfs/unified-vfs-router.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { pathsOfToolCall } from '../../src/security/permission-modes.js';

let dir: string;
let workspace: string;
let source: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-boundary-'));
  workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace });
  source = path.join(workspace, 'test.docx');
  const zip = new AdmZip();
  zip.addFile('word/media/image.png', Buffer.from('image'));
  zip.writeZip(source);
});
afterEach(() => { resetWorkspaceIsolation(); fs.rmSync(dir, { recursive: true, force: true }); });

it.each(['outside', '.git'])('refuses extraction to %s using the editor write policy', async kind => {
  const dest = kind === 'outside' ? path.join(dir, 'outside') : path.join(workspace, kind);
  expect(UnifiedVfsRouter.Instance.resolvePath(path.join(dest, 'image.png'), workspace, 'write').valid).toBe(false);
  expect((await new DocumentTool().extractEmbeddedImages(source, dest)).success).toBe(false);
  expect(fs.existsSync(path.join(dest, 'image.png'))).toBe(false);
});
it('refuses a symlinked destination outside the workspace', async () => {
  fs.mkdirSync(path.join(dir, 'outside'));
  const dest = path.join(workspace, 'link');
  fs.symlinkSync(path.join(dir, 'outside'), dest, 'dir');
  expect((await new DocumentTool().extractEmbeddedImages(source, dest)).success).toBe(false);
  expect(fs.readdirSync(path.join(dir, 'outside'))).toEqual([]);
});
it('does not overwrite existing output', async () => {
  const dest = path.join(workspace, 'images'); fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'image.png'), 'original');
  expect((await new DocumentTool().extractEmbeddedImages(source, dest)).success).toBe(false);
  expect(fs.readFileSync(path.join(dest, 'image.png'), 'utf8')).toBe('original');
});
it('rejects non-image archive entries', async () => {
  const zip = new AdmZip(); zip.addFile('word/media/authorized_keys', Buffer.from('synthetic'));
  zip.writeZip(source);
  const dest = path.join(workspace, 'images');
  await new DocumentTool().extractEmbeddedImages(source, dest);
  expect(fs.existsSync(path.join(dest, 'authorized_keys'))).toBe(false);
});
it('extracts an image in the workspace', async () => {
  const dest = path.join(workspace, 'images');
  expect((await new DocumentTool().extractEmbeddedImages(source, dest)).success).toBe(true);
  expect(fs.readFileSync(path.join(dest, 'image.png'), 'utf8')).toBe('image');
});
it('includes output_dir in central permission and trust checks', () => {
  expect(pathsOfToolCall({ path: 'test.docx', output_dir: '../outside' }, 'document')).toEqual(['test.docx', '../outside']);
});
