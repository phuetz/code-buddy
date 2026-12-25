import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BrowserTool } from '../../src/tools/browser-tool.js';
import { OperationHistory } from '../../src/tools/advanced/operation-history.js';
import { UnifiedVfsRouter } from '../../src/services/vfs/unified-vfs-router.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

let dir: string;
let workspace: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'internal-vfs-'));
  workspace = path.join(dir, 'workspace');
  fs.mkdirSync(workspace);
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace, strictMode: true });
});
afterEach(() => { vi.restoreAllMocks(); resetWorkspaceIsolation(); fs.rmSync(dir, { recursive: true, force: true }); });

it('does no asynchronous filesystem work in the browser constructor', () => {
  const ensure = vi.spyOn(UnifiedVfsRouter.Instance, 'ensureDir').mockResolvedValue();
  new BrowserTool({ screenshotDir: path.join(dir, 'cache') });
  expect(ensure).not.toHaveBeenCalled();
});

it.each(['state', 'state~1'])('persists and reloads internal history outside the workspace without opening document writes (%s)', async state => {
  const persistPath = path.join(dir, state, 'operation-history.json');
  const history = new OperationHistory({ persistPath });
  await history.initialize();
  const id = await history.record('fixture', [], []);
  expect(fs.existsSync(persistPath)).toBe(true);
  const restored = new OperationHistory({ persistPath });
  await restored.initialize();
  expect(restored.getHistory()).toMatchObject([{ id, description: 'fixture' }]);
  await expect(UnifiedVfsRouter.Instance.writeFile(persistPath, 'untrusted')).rejects.toThrow();
});

it('writes internal screenshots, guards explicit output paths and reports cache errors', async () => {
  const cache = path.join(dir, 'cache');
  const tool = new BrowserTool({ screenshotDir: cache });
  const screenshot = vi.fn(async () => Buffer.from('image'));
  const close = vi.fn(async () => {});
  tool._injectPlaywright({ chromium: { launch: async () => ({ close, newContext: async () => ({ close, newPage: async () => ({ close, screenshot }) }) }) } });
  try {
    expect((await tool.execute({ action: 'screenshot' })).success).toBe(true);
    expect(fs.readdirSync(cache)).toHaveLength(1);
    expect(fs.readFileSync(path.join(cache, fs.readdirSync(cache)[0]!), 'utf8')).toBe('image');
    const outside = path.join(dir, 'outside.png');
    expect((await tool.execute({ action: 'screenshot', screenshotOptions: { path: outside } })).success).toBe(false);
    expect(fs.existsSync(outside)).toBe(false);
    const inside = path.join(workspace, 'captures', 'inside.png');
    expect((await tool.execute({ action: 'screenshot', screenshotOptions: { path: inside } })).success).toBe(true);
    expect(fs.readFileSync(inside, 'utf8')).toBe('image');
    const blocked = path.join(dir, 'file');
    fs.writeFileSync(blocked, 'not a directory');
    tool.updateConfig({ screenshotDir: path.join(blocked, 'cache') });
    expect(await tool.execute({ action: 'screenshot' })).toMatchObject({ success: false, error: expect.stringContaining('Screenshot failed') });
  } finally { await tool.dispose(); }
});
