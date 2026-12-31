/** RUN_REAL_TESTS=1 npm test -- tests/tools/workspace-default-outputs.real.test.ts */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ScreenshotTool } from '../../src/tools/screenshot-tool.js';
import { ComputerControlTool } from '../../src/tools/computer-control-tool.js';
import { VideoExecuteTool, ClipboardExecuteTool, ExportExecuteTool } from '../../src/tools/registry/multimodal-tools.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

// No sensor, VFS, ffmpeg, clipboard or tool mocks. Never use the operator display.
describe.skipIf(process.platform !== 'linux')('real embedded output flow on a private Xvfb', () => {
  let root: string;
  let workspace: string;
  let host: string;
  let cwd: string;
  let xvfb: ChildProcess | undefined;
  let clipboardOwner: ChildProcess | undefined;

  const stop = async (child: ChildProcess | undefined) => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  };

  beforeAll(async () => {
    cwd = process.cwd();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-live-')));
    workspace = path.join(root, 'project');
    host = path.join(root, 'electron-launch');
    fs.mkdirSync(workspace);
    fs.mkdirSync(host);
    const runtime = path.join(root, 'runtime');
    fs.mkdirSync(runtime, { mode: 0o700 });
    vi.stubEnv('XDG_RUNTIME_DIR', runtime);
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', `unix:path=${path.join(runtime, 'no-session-bus')}`);
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('CODEBUDDY_COMPUTER_OBSERVED', 'false');
    vi.stubEnv('CODEBUDDY_VISUAL_REGIONS', 'false');
    xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '320x240x24', '-nolisten', 'tcp'], {
      stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
    });
    let displayErrors = '';
    xvfb.stderr!.on('data', (chunk: Buffer) => { displayErrors = (displayErrors + chunk.toString()).slice(-2000); });
    const display = await new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`Private Xvfb startup timed out: ${displayErrors}`)), 5000);
      xvfb!.once('error', error => { clearTimeout(timeout); reject(error); });
      xvfb!.once('exit', code => { clearTimeout(timeout); reject(new Error(`Private Xvfb exited: ${code}: ${displayErrors}`)); });
      let value = '';
      xvfb!.stdio[3]!.on('data', (chunk: Buffer) => {
        value += chunk.toString();
        if (value.includes('\n')) { clearTimeout(timeout); resolve(`:${value.trim()}`); }
      });
    });
    vi.stubEnv('DISPLAY', display);
    process.chdir(host);
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: host, strictMode: true });
    console.log(JSON.stringify({ privateDisplay: display, xvfbPid: xvfb.pid, cwd: host, workspace }));
  });

  afterAll(async () => {
    await stop(clipboardOwner);
    await stop(xvfb);
    console.log(JSON.stringify({ xvfbStopped: xvfb?.signalCode ?? xvfb?.exitCode, clipboardStopped: clipboardOwner?.signalCode ?? clipboardOwner?.exitCode }));
    vi.unstubAllEnvs();
    process.chdir(cwd);
    resetWorkspaceIsolation();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('writes actual outputs inside the scoped workspace and reports capture failures', async () => {
    const screenshot = new ScreenshotTool();
    const video = new VideoExecuteTool();
    const exporter = new ExportExecuteTool();
    const clipboard = new ClipboardExecuteTool();
    const computer = new ComputerControlTool();
    await getWorkspaceIsolation().withWorkspaceRootAsync(workspace, async () => {
      const shot = await screenshot.capture({ fullscreen: true });
      expect(shot.success, shot.error).toBe(true);
      const imagePath = (shot.data as { path: string }).path;
      expect(path.dirname(imagePath)).toBe(path.join(workspace, '.codebuddy/screenshots'));
      const png = fs.readFileSync(imagePath);
      expect(png.subarray(1, 4).toString()).toBe('PNG');

      clipboardOwner = spawn('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-i', '-quiet'], { stdio: ['pipe', 'ignore', 'pipe'] });
      clipboardOwner.stdin!.end(png);
      await vi.waitFor(() => {
        const read = spawnSync('xclip', ['-selection', 'clipboard', '-t', 'image/png', '-o'], { timeout: 1000 });
        expect(read.status).toBe(0);
        expect(read.stdout).toEqual(png);
      }, { timeout: 5000, interval: 50 });
      const pasted = await clipboard.execute({ operation: 'read_image' });
      expect(pasted.success, pasted.error).toBe(true);
      const clipboardDir = path.join(workspace, '.codebuddy/clipboard');
      expect(fs.readFileSync(path.join(clipboardDir, fs.readdirSync(clipboardDir)[0]!))).toEqual(png);

      const clip = path.join(workspace, 'clip.mp4');
      expect(spawnSync('ffmpeg', ['-f', 'lavfi', '-i', 'color=red:s=32x32:d=1', '-threads', '1', clip]).status).toBe(0);
      const args = { operation: 'extract_frames', path: clip, timestamps: [0] };
      const frames = await video.execute(args);
      expect(frames.success, frames.error).toBe(true);
      const frame = path.join(workspace, '.codebuddy/frames/clip/frame_1.jpg');
      const original = fs.readFileSync(frame);
      const repeated = await video.execute(args);
      expect(repeated.success).toBe(false);
      expect(repeated.error).toContain('output_dir');
      expect(fs.readFileSync(frame)).toEqual(original);

      const exported = await exporter.execute({ operation: 'code_snippets', messages: [{ role: 'assistant', content: '```ts\nconst proof = 1;\n```' }] });
      expect(exported.success, exported.error).toBe(true);
      expect(fs.readFileSync(path.join(workspace, '.codebuddy/exports/snippets/snippet_1.ts'), 'utf8')).toBe('const proof = 1;');

      const snapshot = await computer.execute({ action: 'snapshot_with_screenshot' });
      expect(snapshot.success, snapshot.error).toBe(true);
      expect((snapshot.data as { screenshot: string }).screenshot.length).toBeGreaterThan(0);
      expect(fs.readdirSync(path.join(workspace, '.codebuddy/screenshots')).length).toBeGreaterThanOrEqual(2);

      const outside = path.join(root, 'outside.png');
      const refused = await screenshot.capture({ outputPath: outside });
      expect(refused.success).toBe(false);
      expect(fs.existsSync(outside)).toBe(false);
      vi.stubEnv('DISPLAY', '');
      const unavailable = await computer.execute({ action: 'snapshot_with_screenshot' });
      expect(unavailable.success).toBe(false);
      expect(unavailable.error).toContain('No DISPLAY/WAYLAND_DISPLAY');
      expect(fs.readdirSync(host)).toEqual([]);
      console.log(JSON.stringify({ screenshotBytes: png.length, frameBytes: original.length, clipboardBytes: png.length,
        snapshotSuccess: snapshot.success, repeatedError: repeated.error, outsideError: refused.error, noDisplayError: unavailable.error }));
    });
  }, 30_000);
});
