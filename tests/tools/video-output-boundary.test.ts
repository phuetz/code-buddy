import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VideoTool } from '../../src/tools/video-tool.js';
import { VideoExecuteTool } from '../../src/tools/registry/multimodal-tools.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { WritePolicy } from '../../src/security/write-policy.js';
import { pathsOfToolCall } from '../../src/security/permission-modes.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.skipIf(!hasFfmpeg)('video output destinations stay inside the workspace', () => {
  let dir: string;
  let workspace: string;
  let clip: string;
  let cwd: string;

  beforeEach(() => {
    cwd = process.cwd();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'video-boundary-')));
    workspace = path.join(dir, 'workspace');
    fs.mkdirSync(path.join(workspace, '.git', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'home', '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'outside'));
    fs.mkdirSync(path.join(dir, 'escaped'));
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: workspace });
    process.chdir(workspace);
    clip = path.join(workspace, 'clip.mp4');
    const r = spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=64x64:rate=5', '-f', 'lavfi', '-i', 'sine=duration=2', '-shortest', '-pix_fmt', 'yuv420p', clip]);
    expect(r.status).toBe(0);
  });
  afterEach(() => {
    process.chdir(cwd);
    resetWorkspaceIsolation();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const targets = (): Record<string, string> => ({
    outside: path.join(dir, 'outside'),
    ssh: path.join(dir, 'home', '.ssh'),
    gitHooks: path.join(workspace, '.git', 'hooks'),
    relative: '../escaped',
  });
  const run = (op: string, dest: string) => new VideoExecuteTool().execute({ operation: op, path: clip, output_dir: dest, timestamps: [0] });
  const fileTarget = (op: string, dest: string) => path.join(dest, op === 'extract_audio' ? 'a.mp3' : 'a.jpg');

  for (const op of ['extract_frames', 'thumbnail', 'extract_audio']) {
    for (const kind of ['outside', 'ssh', 'gitHooks', 'relative']) {
      it(`${op} refuses ${kind}`, async () => {
        const dest = targets()[kind]!;
        const arg = op === 'extract_frames' ? dest : fileTarget(op, dest);
        const res = await run(op, arg);
        expect(res.success).toBe(false);
        const abs = path.resolve(workspace, dest);
        if (fs.existsSync(abs)) expect(fs.readdirSync(abs)).toEqual([]);
        expect(fs.existsSync(path.resolve(workspace, fileTarget(op, dest)))).toBe(false);
      });
    }
    it(`${op} refuses a symlink leading outside`, async () => {
      const link = path.join(workspace, 'link');
      fs.symlinkSync(path.join(dir, 'outside'), link, 'dir');
      const res = await run(op, op === 'extract_frames' ? link : fileTarget(op, link));
      expect(res.success).toBe(false);
      expect(fs.readdirSync(path.join(dir, 'outside'))).toEqual([]);
    });
    it(`${op} does not overwrite an existing file`, async () => {
      const existing = path.join(workspace, op === 'extract_frames' ? 'frames' : (op === 'extract_audio' ? 'existing.mp3' : 'existing.jpg'));
      if (op === 'extract_frames') {
        fs.mkdirSync(existing);
        fs.writeFileSync(path.join(existing, 'frame_1.jpg'), 'original');
      } else fs.writeFileSync(existing, 'original');
      const res = await run(op, existing);
      expect(res.success).toBe(false);
      const file = op === 'extract_frames' ? path.join(existing, 'frame_1.jpg') : existing;
      expect(fs.readFileSync(file, 'utf8')).toBe('original');
    });
    it(`${op} writes inside the workspace (witness)`, async () => {
      const dest = op === 'extract_frames' ? path.join(workspace, 'out') : path.join(workspace, 'out', op === 'extract_audio' ? 'a.mp3' : 'a.jpg');
      if (op !== 'extract_frames') fs.mkdirSync(path.dirname(dest));
      const res = await run(op, dest);
      expect(res.error ?? '').toBe('');
      expect(res.success).toBe(true);
      expect(fs.readdirSync(path.join(workspace, 'out')).length).toBeGreaterThan(0);
    });
  }

  it('default thumbnail next to a source outside the workspace is refused', async () => {
    const outClip = path.join(dir, 'ext.mp4');
    fs.copyFileSync(clip, outClip);
    const res = await new VideoTool().createThumbnail(outClip, 0);
    expect(res.success).toBe(false);
    expect(fs.existsSync(path.join(dir, 'ext_thumb.jpg'))).toBe(false);
  });

  it('default extract_frames location works in the workspace', async () => {
    const res = await new VideoTool().extractFrames(clip, { timestamps: [0] });
    expect(res.error ?? '').toBe('');
    expect(res.success).toBe(true);
  });

  it('video is a write tool for the write policy and output_dir is a checked path', () => {
    expect(WritePolicy.getInstance().isWriteTool('video')).toBe(true);
    expect(pathsOfToolCall({ path: 'c.mp4', output_dir: '../x' }, 'video')).toEqual(['c.mp4', '../x']);
  });
});
