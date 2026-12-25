import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScreenshotTool, setScreenshotSensor } from '../../src/tools/screenshot-tool.js';
import { ClipboardTool } from '../../src/tools/clipboard-tool.js';
import { ExportTool } from '../../src/tools/export-tool.js';
import { VideoTool } from '../../src/tools/video-tool.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

// Only the clipboard provider and screen sensor are simulated: the VFS,
// workspace context, write guards, files and ffmpeg are real.
vi.mock('child_process', async importOriginal => {
  const original = await importOriginal<typeof import('child_process')>();
  return {
    ...original,
    spawnSync: vi.fn((command: string, args: string[]) => {
      if (command === 'xclip') return { status: 0, stdout: Buffer.from('image fixture') };
      if (command === 'pngpaste' || command === 'powershell') {
        fs.writeFileSync(args[args.length - 1]!, 'image fixture');
        return { status: 0 };
      }
      return original.spawnSync(command, args);
    }),
    execSync: vi.fn(() => Buffer.alloc(0)),
  };
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let root: string;
let workspace: string;
let host: string;
let cwd: string;
let shot: ScreenshotTool;
let clipboard: ClipboardTool;
let exporter: ExportTool;
let video: VideoTool;
const messages = [{ role: 'assistant' as const, content: '```ts\nconst proof = 1;\n```' }];

beforeEach(() => {
  cwd = process.cwd();
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-defaults-')));
  workspace = path.join(root, 'project');
  host = path.join(root, 'electron-launch');
  fs.mkdirSync(workspace);
  fs.mkdirSync(host);
  process.chdir(host);
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: host, strictMode: true });
  // Instances outlive turns, and must not cache the construction-time root.
  shot = new ScreenshotTool();
  clipboard = new ClipboardTool();
  exporter = new ExportTool();
  video = new VideoTool();
  setScreenshotSensor(async outputPath => {
    fs.writeFileSync(outputPath, 'screen fixture');
    return { path: outputPath, size: '14 B', timestamp: new Date().toISOString() };
  });
});

afterEach(() => {
  setScreenshotSensor(null);
  process.chdir(cwd);
  resetWorkspaceIsolation();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each(['configured', 'embedded'] as const)('%s workspace differs from cwd', mode => {
  const run = <T>(fn: () => Promise<T>): Promise<T> => {
    const isolation = getWorkspaceIsolation();
    if (mode === 'embedded') return isolation.withWorkspaceRootAsync(workspace, fn);
    isolation.setWorkspaceRoot(workspace);
    return fn();
  };

  it('screenshot saves and lists the default file in the active workspace', () => run(async () => {
    const result = await shot.capture();
    expect(result.success, result.error).toBe(true);
    const file = (result.data as { path: string }).path;
    expect(path.dirname(file)).toBe(path.join(workspace, '.codebuddy/screenshots'));
    expect(fs.statSync(file).size).toBeGreaterThan(0);
    expect((await shot.listScreenshots()).output).toContain(path.basename(file));
    expect(fs.readdirSync(host)).toEqual([]);
  }));

  it('clipboard saves its default image in the active workspace', () => run(async () => {
    const result = await clipboard.readImage();
    expect(result.success, result.error).toBe(true);
    const dir = path.join(workspace, '.codebuddy/clipboard');
    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect(fs.statSync(path.join(dir, fs.readdirSync(dir)[0]!)).size).toBeGreaterThan(0);
    expect(fs.readdirSync(host)).toEqual([]);
  }));

  it('exports code snippets in the active workspace', () => run(async () => {
    const result = await exporter.exportCodeSnippets(messages);
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(path.join(workspace, '.codebuddy/exports/snippets/snippet_1.ts'), 'utf8')).toBe('const proof = 1;');
    expect((await exporter.listExports()).output).toContain('snippet_1.ts');
    expect(fs.readdirSync(host)).toEqual([]);
  }));

  it('uses the same workspace for default conversation and CSV exports', () => run(async () => {
    const results = await Promise.all([
      exporter.exportConversation(messages, { format: 'json' }),
      exporter.exportToCSV([{ proof: 1 }]),
    ]);
    for (const result of results) {
      expect(result.success, result.error).toBe(true);
      const file = (result.data as { path: string }).path;
      expect(path.dirname(file)).toBe(path.join(workspace, '.codebuddy/exports'));
      expect(fs.statSync(file).size).toBeGreaterThan(0);
    }
    expect(fs.readdirSync(host)).toEqual([]);
  }));

  it.skipIf(!hasFfmpeg)('extracts default frames and explains a repeated extraction without overwriting', () => run(async () => {
    const clip = path.join(workspace, 'clip.mp4');
    expect(spawnSync('ffmpeg', ['-f', 'lavfi', '-i', 'color=red:s=32x32:d=1', '-threads', '1', clip]).status).toBe(0);
    const first = await video.extractFrames(clip, { timestamps: [0] });
    expect(first.success, first.error).toBe(true);
    const frame = path.join(workspace, '.codebuddy/frames/clip/frame_1.jpg');
    const original = fs.readFileSync(frame);
    expect(original.length).toBeGreaterThan(0);
    const second = await video.extractFrames(clip, { timestamps: [0] });
    expect(second.success).toBe(false);
    expect(second.error).toMatch(/already exists.*refusing to overwrite/i);
    expect(second.error).toMatch(/output_dir/);
    expect(fs.readFileSync(frame)).toEqual(original);
    expect(fs.readdirSync(host)).toEqual([]);
  }));

  it('still refuses explicit outside destinations before writing', () => run(async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    const results = await Promise.all([
      shot.capture({ outputPath: path.join(outside, 'screen.png') }),
      clipboard.readImage(path.join(outside, 'clipboard.png')),
      exporter.exportCodeSnippets(messages, { outputDir: outside }),
    ]);
    for (const result of results) {
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/refused/i);
    }
    expect(fs.readdirSync(outside)).toEqual([]);
  }));

  it('validates default destinations too, refusing a symlink escape', () => run(async () => {
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(workspace, '.codebuddy'), 'junction');
    const results = await Promise.all([
      shot.capture(), clipboard.readImage(), exporter.exportCodeSnippets(messages),
      exporter.exportConversation(messages, { format: 'json' }), exporter.exportToCSV([{ proof: 1 }]),
    ]);
    for (const result of results) expect(result.success, result.output).toBe(false);
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(host)).toEqual([]);
  }));
});

it('reuses one exporter across concurrent embedded workspaces without leaking the root', async () => {
  const sibling = path.join(root, 'sibling');
  fs.mkdirSync(sibling);
  const isolation = getWorkspaceIsolation();
  await Promise.all([workspace, sibling].map(dir => isolation.withWorkspaceRootAsync(dir, async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    const result = await exporter.exportCodeSnippets(messages);
    expect(result.success, result.error).toBe(true);
    expect((result.data as { directory: string }).directory).toBe(path.join(dir, '.codebuddy/exports/snippets'));
  })));
  expect(isolation.getConfig().workspaceRoot).toBe(host);
  expect(isolation.validatePath(path.join(sibling, 'file.txt'), 'test', 'write').valid).toBe(false);
  expect(fs.readdirSync(host)).toEqual([]);
});
