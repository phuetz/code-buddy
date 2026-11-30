import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComputerControlTool } from '../../src/tools/computer-control-tool.js';
import { getSmartSnapshotManager } from '../../src/desktop-automation/index.js';
import { setScreenshotSensor } from '../../src/tools/screenshot-tool.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
let root: string;
let workspace: string;
let cwd: string;
let capturedPath: string | undefined;

beforeEach(() => {
  cwd = process.cwd();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-result-')));
  workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const host = path.join(root, 'electron-launch');
  fs.mkdirSync(host);
  process.chdir(host);
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: host, strictMode: true });
  vi.stubEnv('CODEBUDDY_COMPUTER_OBSERVED', 'false');
  // Only the OS accessibility source and screen sensor are replaced. Exercise
  // execute -> capture -> real VFS/guards -> normalization/base64 -> tool result.
  vi.spyOn(getSmartSnapshotManager(), 'takeSnapshot').mockResolvedValue({
    id: 'snapshot-test', timestamp: new Date(), source: 'test', elements: [],
    elementMap: new Map(), screenSize: { width: 1, height: 1 }, valid: true, ttl: 5000,
  });
  capturedPath = undefined;
  setScreenshotSensor(async outputPath => {
    capturedPath = outputPath;
    fs.writeFileSync(outputPath, png);
    return { path: outputPath, size: `${png.length} B`, timestamp: new Date().toISOString() };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  setScreenshotSensor(null);
  process.chdir(cwd);
  resetWorkspaceIsolation();
  fs.rmSync(root, { recursive: true, force: true });
});

const snapshot = () => getWorkspaceIsolation().withWorkspaceRootAsync(workspace,
  () => new ComputerControlTool().execute({ action: 'snapshot_with_screenshot' }));

it('returns image evidence backed by a file in the embedded workspace', async () => {
  const result = await snapshot();
  expect(result.success, result.error).toBe(true);
  expect(capturedPath).toBeDefined();
  expect(path.dirname(capturedPath!)).toBe(path.join(workspace, '.codebuddy/screenshots'));
  expect(fs.readFileSync(capturedPath!)).toEqual(png);
  expect((result.data as { screenshot?: string }).screenshot).toBeTruthy();
});

it('reports the capture failure instead of success without an image', async () => {
  setScreenshotSensor(async () => { throw new Error('screen sensor unavailable'); });
  const result = await snapshot();
  expect(result.success).toBe(false);
  expect(result.error).toContain('screen sensor unavailable');
});

it('reports an unreadable image even when the capture sensor claims success', async () => {
  setScreenshotSensor(async outputPath => ({ path: outputPath, size: '0 B', timestamp: new Date().toISOString() }));
  const result = await snapshot();
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/not found|ENOENT|no screenshot/i);
});

it.skipIf(process.platform !== 'linux')('returns the real headless failure end to end without a sensor or accessibility stub', async () => {
  vi.restoreAllMocks();
  setScreenshotSensor(null);
  vi.stubEnv('DISPLAY', '');
  vi.stubEnv('WAYLAND_DISPLAY', '');
  const result = await snapshot();
  expect(result.success).toBe(false);
  expect(result.error).toContain('No DISPLAY/WAYLAND_DISPLAY');
  expect((result.data as { screenshot?: string | null }).screenshot).toBeNull();
  const dir = path.join(workspace, '.codebuddy/screenshots');
  expect(fs.readdirSync(dir)).toEqual([]);
});
