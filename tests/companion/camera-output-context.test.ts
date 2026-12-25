import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { captureCameraSnapshot } from '../../src/companion/camera.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

let root: string;
let workspace: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'camera-context-')));
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace });
});
afterEach(() => {
  resetWorkspaceIsolation();
  fs.rmSync(root, { recursive: true, force: true });
});

const ffmpegDisponible = spawnSync('ffmpeg', ['-version']).status === 0;
it.skipIf(process.platform !== 'linux' || !ffmpegDisponible)('la capture interne réelle atteint ffmpeg avec une destination privée hors workspace (Linux + ffmpeg requis)', async () => {
  // Aucun accès à une vraie caméra : périphérique inexistant choisi par le banc.
  // Capture de production, sans runtime ni capture injectés.
  const device = path.join(root, 'camera-absente');
  const result = await captureCameraSnapshot({
    cwd: workspace,
    outputPath: path.join(root, 'prive/frame.png'),
    device,
    recordPercept: false,
    recordSafetyEvent: false,
  });
  expect(result.success).toBe(false);
  expect(result.error).not.toMatch(/refused|read.only|workspace/i);
  expect(result.error).toContain('ffmpeg exited');
  expect(result.error).toContain(device);
});
