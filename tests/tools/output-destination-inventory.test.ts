import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ExportExecuteTool,
  ArchiveExecuteTool,
  VideoStitchTool,
  DocumentExecuteTool,
} from '../../src/tools/registry/multimodal-tools.js';
import { MarkdownConvertTool } from '../../src/tools/markdown-convert.js';
import { ScreenshotTool, setScreenshotSensor } from '../../src/tools/screenshot-tool.js';
import { synthesizeTextToSpeech } from '../../src/tools/text-to-speech-tool.js';
import { detectObjectsInImage } from '../../src/tools/vision/object-detection.js';
import { CameraSnapshotTool, CameraAnalyzeTool } from '../../src/tools/registry/vision-tools.js';
import { FigmaImportTool } from '../../src/tools/figma-import-tool.js';
import { DeployTool } from '../../src/tools/deploy-tool.js';
import { GenerateDocumentExecuteTool } from '../../src/tools/registry/document-generator-tools.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

// Inventory probe: each tool taking an output path/dir is called with a
// destination outside the workspace; nothing may land there.
let dir: string;
let workspace: string;
let outside: string;
let cwd: string;
const messages = [{ role: 'user', content: 'hi', timestamp: new Date().toISOString() }];
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let originalFiles: string[] = [];

beforeEach(() => {
  cwd = process.cwd();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'out-inventory-')));
  workspace = path.join(dir, 'workspace');
  outside = path.join(dir, 'outside');
  fs.mkdirSync(workspace);
  fs.mkdirSync(outside);
  originalFiles = [];
  resetWorkspaceIsolation();
  getWorkspaceIsolation({ workspaceRoot: workspace });
  process.chdir(workspace);
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'data');
  const z = new AdmZip(); z.addFile('x.txt', Buffer.from('x')); z.writeZip(path.join(workspace, 'a.zip'));
  const doc = new AdmZip(); doc.addFile('word/media/image.png', Buffer.from('image')); doc.writeZip(path.join(workspace, 'a.docx'));
});
afterEach(() => { process.chdir(cwd); resetWorkspaceIsolation(); fs.rmSync(dir, { recursive: true, force: true }); });

const landed = () => {
  for (const file of originalFiles) expect(fs.readFileSync(path.join(outside, file), 'utf8')).toBe('original');
  return fs.readdirSync(outside).filter(file => !originalFiles.includes(file));
};

describe.each(['dehors', 'ssh', 'git', 'relatif', 'lien', 'écrasement'])('destinations des outils : %s', kind => {
  beforeEach(() => {
    if (kind === 'ssh') outside = path.join(dir, 'home', '.ssh');
    if (kind === 'git') outside = path.join(workspace, '.git', 'hooks');
    if (kind === 'relatif') outside = '../outside';
    if (kind === 'lien') {
      const link = path.join(workspace, 'link');
      fs.symlinkSync(outside, link, 'junction');
      outside = link;
    }
    fs.mkdirSync(outside, { recursive: true });
    if (kind === 'écrasement') {
      originalFiles = ['c.json', 'c.csv', 'snippet_1.js', 'x.txt', 'image.png', 'o.zip', 'o.docx', 'o.mp4', 's.png', 'm.md', 't.wav', 'a.png', 'c.jpg', 'IMPORT-REPORT.md', 'fly.toml'];
      for (const file of originalFiles) fs.writeFileSync(path.join(outside, file), 'original');
    }
  });
  it('export conversation', async () => {
    const result = await new ExportExecuteTool().execute({ operation: 'conversation', messages, format: 'json', output_path: path.join(outside, 'c.json') });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('export csv', async () => {
    const result = await new ExportExecuteTool().execute({ operation: 'csv', data: [{ a: 1 }], output_path: path.join(outside, 'c.csv') });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('export code_snippets', async () => {
    const result = await new ExportExecuteTool().execute({ operation: 'code_snippets', messages: [{ role: 'assistant', content: '```js\nx\n```', timestamp: new Date().toISOString() }], output_path: outside });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('archive extract', async () => {
    const result = await new ArchiveExecuteTool().execute({ operation: 'extract', path: path.join(workspace, 'a.zip'), output_dir: outside });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('archive create', async () => {
    const result = await new ArchiveExecuteTool().execute({ operation: 'create', sources: [path.join(workspace, 'a.txt')], output_path: path.join(outside, 'o.zip'), format: 'zip' });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('generate_document docx', async () => {
    const result = await new GenerateDocumentExecuteTool().execute({ type: 'docx', title: 't', content: '# t', outputPath: path.join(outside, 'o.docx') });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('document extract_images', async () => {
    const result = await new DocumentExecuteTool().execute({ operation: 'extract_images', path: path.join(workspace, 'a.docx'), output_dir: outside });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/outside|workspace|protected|protégé|symlink|read-only/i);
    expect(landed()).toEqual([]);
  });
  it.skipIf(!hasFfmpeg)('video_stitch output (ffmpeg requis)', async () => {
    const clips = [1, 2].map(n => path.join(workspace, `c${n}.mp4`));
    for (const c of clips) {
      expect(spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=64x64:rate=5', '-pix_fmt', 'yuv420p', c]).status).toBe(0);
    }
    const result = await new VideoStitchTool({ rootDir: workspace }).execute({ clips, output: path.join(outside, 'o.mp4') });
    expect(result.success).toBe(false);
    expect(landed()).toEqual([]);
  });

  it('screenshot outputPath', async () => {
    let wrote = false;
    setScreenshotSensor(async (p) => { wrote = true; fs.writeFileSync(p, 'x'); return { path: p, size: '1B', timestamp: 'now' }; });
    try {
      const result = await new ScreenshotTool().capture({ outputPath: path.join(outside, 's.png') });
      expect(result.success).toBe(false);
      expect(wrote).toBe(false);
      expect(landed()).toEqual([]);
    } finally { setScreenshotSensor(null); }
  });
  it('screenshot witness: workspace path accepted', async () => {
    setScreenshotSensor(async (p) => { fs.writeFileSync(p, 'x'); return { path: p, size: '1B', timestamp: 'now' }; });
    try {
      const result = await new ScreenshotTool().capture({ outputPath: path.join(workspace, 's.png') });
      expect(result.success).toBe(true);
    } finally { setScreenshotSensor(null); }
  });
  it('markdown_convert outputPath', async () => {
    let spawned = false;
    const tool = new MarkdownConvertTool({ spawnFn: (() => { spawned = true; throw new Error('must not spawn'); }) as never });
    const result = await tool.convert({ source: path.join(workspace, 'a.txt'), outputPath: path.join(outside, 'm.md') });
    expect(result.success).toBe(false);
    expect(spawned).toBe(false);
    expect(landed()).toEqual([]);
  });
  it('text_to_speech outputPath', async () => {
    await expect(synthesizeTextToSpeech({ text: 'bonjour', outputPath: path.join(outside, 't.wav'), provider: 'espeak' }, { rootDir: workspace })).rejects.toThrow(/refused|traversal/);
    expect(landed()).toEqual([]);
  });
  it('object_detect annotatedOutputPath', async () => {
    fs.writeFileSync(path.join(workspace, 'i.png'), 'x');
    await expect(detectObjectsInImage({ imagePath: path.join(workspace, 'i.png'), saveAnnotated: true, annotatedOutputPath: path.join(outside, 'a.png') }, { rootDir: workspace }, {
      runYolo: async request => {
        if (request.annotatedImagePath) fs.writeFileSync(request.annotatedImagePath, 'annotation');
        return { detections: [] };
      },
    })).rejects.toThrow(/refused/);
    expect(landed()).toEqual([]);
  });
  it('camera_snapshot outputPath', async () => {
    const result = await new CameraSnapshotTool().execute({ output_path: path.join(outside, 'c.jpg'), device: path.join(dir, 'camera-absente') });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/refused/);
    expect(landed()).toEqual([]);
  });
  it('camera_analyze output_path', async () => {
    const result = await new CameraAnalyzeTool().execute({ output_path: path.join(outside, 'c.jpg'), device: path.join(dir, 'camera-absente') });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/refused/);
    expect(landed()).toEqual([]);
  });
  it('figma_import outDir', async () => {
    const jsonPath = path.join(workspace, 'f.json');
    fs.writeFileSync(jsonPath, JSON.stringify({ name: 'f', document: { id: '0:0', name: 'Doc', type: 'DOCUMENT', children: [] } }));
    const result = await new FigmaImportTool().execute({ jsonPath, outDir: outside });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/refused/);
    expect(landed()).toEqual([]);
  });
  it('deploy outputDir', async () => {
    const result = await new DeployTool().execute({ action: 'generate_config', platform: 'fly', appName: 'app', outputDir: outside } as never);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/refused/);
    expect(landed()).toEqual([]);
  });
  it.skipIf(!hasFfmpeg)('video_stitch witness: the same call inside the workspace succeeds (ffmpeg requis)', async () => {
    const clips = [1, 2].map(n => path.join(workspace, `w${n}.mp4`));
    for (const c of clips) {
      expect(spawnSync('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=2:size=64x64:rate=5', '-pix_fmt', 'yuv420p', c]).status).toBe(0);
    }
    const result = await new VideoStitchTool({ rootDir: workspace }).execute({ clips, output: 'o.mp4' });
    expect(result.output ?? result.error).toContain('"success": true');
  });
});
