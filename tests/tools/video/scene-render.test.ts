/**
 * scene-render — premium scene clip: pure argv builders + a real ffmpeg render.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, writeFileSync } from 'fs';
import { mkdtemp, rm, stat, mkdir } from 'fs/promises';
import { EventEmitter } from 'events';
import { tmpdir } from 'os';
import { join } from 'path';

import {
  escapeFilterPath,
  escapeSubtitlesPath,
  FALLBACK_TITLE_FONT,
  buildSceneVideoArgs,
  buildHeroCardArgs,
  buildFallbackStillArgs,
  computeFramedLayout,
  renderScene,
} from '../../../src/tools/video/scene-render.js';
import { repoScratchRoot } from '../../helpers/tmp.js';

describe('pure builders', () => {
  it('escapes subtitles path special chars', () => {
    expect(escapeSubtitlesPath("/a/b:c'd.ass")).toBe("/a/b\\:c\\'d.ass");
  });

  it('escapes Windows paths embedded in ffmpeg filter values', () => {
    expect(escapeFilterPath('D:\\clips\\title.txt')).toBe('D\\:/clips/title.txt');
    const args = buildSceneVideoArgs({
      ffmpegBin: 'ffmpeg',
      still: 'D:\\clips\\still.png',
      outPath: 'D:\\clips\\scene.mp4',
      duration: 3,
      width: 1920,
      height: 1080,
      assPath: 'D:\\clips\\scene.ass',
      lead: 0.6,
    });
    expect(args.join(' ')).toContain("subtitles='D\\:/clips/scene.ass'");
  });

  it('buildSceneVideoArgs (with narration + captions)', () => {
    const args = buildSceneVideoArgs({
      ffmpegBin: 'ffmpeg',
      still: '/s.png',
      outPath: '/o.mp4',
      duration: 8,
      width: 1920,
      height: 1080,
      narrationWav: '/n.wav',
      assPath: '/c.ass',
      lead: 0.6,
    });
    const s = args.join(' ');
    expect(s).toContain('zoompan=');
    expect(s).toContain('vignette=PI/4.5');
    expect(s).toContain("subtitles='/c.ass'");
    expect(s).toContain('adelay=600:all=1');
    expect(s).toContain('atrim=0:8');
    expect(args).toEqual(expect.arrayContaining(['-map', '[v]', '-map', '[a]']));
    expect(args[args.length - 1]).toBe('/o.mp4');
  });

  it('buildSceneVideoArgs (no narration → video only, no audio map)', () => {
    const args = buildSceneVideoArgs({
      ffmpegBin: 'ffmpeg',
      still: '/s.png',
      outPath: '/o.mp4',
      duration: 4,
      width: 1280,
      height: 720,
      lead: 0.6,
    });
    expect(args.join(' ')).not.toContain('adelay');
    expect(args.filter((a) => a === '[a]')).toHaveLength(0);
    expect(args).toEqual(expect.arrayContaining(['-map', '[v]']));
  });

  it('buildHeroCardArgs / buildFallbackStillArgs', () => {
    const hero = buildHeroCardArgs({
      width: 1920,
      height: 1080,
      c0: '#000',
      c1: '#111',
      title: 'Hi',
      subtitle: 'sub',
      outPath: '/h.png',
      big: true,
    });
    expect(hero).toEqual(
      expect.arrayContaining(['gradient:#000-#111', '-annotate', '+0-40', 'Hi'])
    );
    const fb = buildFallbackStillArgs({
      ffmpegBin: 'ffmpeg',
      width: 1920,
      height: 1080,
      c0: '#0f2027',
      c1: '#2c5364',
      titleFile: '/t.txt',
      outPath: '/f.png',
    });
    expect(fb.join(' ')).toContain('gradients=s=1920x1080:c0=0x0f2027');
    expect(fb.join(' ')).toContain(`textfile='${escapeFilterPath('/t.txt')}'`);
  });

  // GK4 scene 2: subtitle "Détection de sommeil" was drawn at 0.152*h while the
  // mermaid started at 0.14*h, so the label sat on top of the diagram.
  it('keeps the 9:16 subtitle inside the title band so it cannot overlap a diagram', () => {
    const withSub = computeFramedLayout(1080, 1920, true);
    expect(withSub.subtitleY + withSub.subSize).toBeLessThanOrEqual(withSub.titleZone);
    const noSub = computeFramedLayout(1080, 1920, false);
    expect(noSub.titleZone).toBeLessThan(withSub.titleZone);
  });
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

describe.runIf(hasFfmpeg)('renderScene — real', () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'buddy-scene-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('renders an animated text card (no narration) at 1080p', async () => {
    const out = join(dir, 'card.mp4');
    const res = await renderScene(
      {
        id: 'card',
        title: 'Bonjour',
        subtitle: 'un sous-titre',
        duration: 3,
        visual: { kind: 'text' },
        c0: '#0f2027',
        c1: '#2c5364',
        outPath: out,
      },
      { workDir: dir }
    );
    expect(res.ok, res.error).toBe(true);
    const st = await stat(out);
    expect(st.size).toBeGreaterThan(1000);
    const dim = spawnSync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=width,height',
      '-of',
      'csv=p=0',
      out,
    ]);
    expect(dim.stdout.toString().trim()).toBe('1920,1080');
  }, 60_000);

  // The ffmpeg-only still (no ImageMagick) used to put the `gradients` source inside `-vf`,
  // which ffmpeg rejects ("0 input(s)"); the card tests above go through ImageMagick instead.
  // Its drawtext font is DejaVu outside Windows: skipped where that file is absent (e.g. macOS).
  it.skipIf(!existsSync(FALLBACK_TITLE_FONT))('renders a text card through the ffmpeg-only fallback (no ImageMagick)', async () => {
    const workDir = join(dir, 'fallback work');
    await mkdir(workDir, { recursive: true });
    const out = join(workDir, 'fallback.mp4');
    const res = await renderScene(
      {
        id: 'fallback',
        title: 'Repli',
        duration: 2,
        visual: { kind: 'text' },
        c0: '#0f2027',
        c1: '#2c5364',
        outPath: out,
      },
      { workDir, noImageMagick: true }
    );
    expect(res.ok, res.error).toBe(true);
    expect((await stat(out)).size).toBeGreaterThan(1000);
  }, 60_000);

  it('renders a framed image scene with narration + captions (has audio)', async () => {
    // a fake "screenshot" and a short narration wav, both via ffmpeg
    const img = join(dir, 'shot.png');
    spawnSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=900x560',
      '-frames:v',
      '1',
      img,
    ]);
    const wav = join(dir, 'nar.wav');
    spawnSync('ffmpeg', [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:duration=3',
      wav,
    ]);
    const out = join(dir, 'scene.mp4');
    const res = await renderScene(
      {
        id: 'scene',
        title: 'Une démo',
        subtitle: 'écran réel',
        narrationText: 'Voici une belle démonstration de Code Buddy en action.',
        narrationWav: wav,
        duration: 4.5,
        visual: { kind: 'image', imagePath: img },
        outPath: out,
      },
      { workDir: dir }
    );
    expect(res.ok, res.error).toBe(true);
    const hasAudio = spawnSync('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'a',
      '-show_entries',
      'stream=codec_type',
      '-of',
      'csv=p=0',
      out,
    ])
      .stdout.toString()
      .trim();
    expect(hasAudio).toBe('audio');
  }, 60_000);
});

describe('renderScene — ImageMagick selection', () => {
  it.each(['missing identify', 'system convert', 'magick', 'legacy', 'throwing probe', 'identify magick', 'explicit system', 'bare convert', 'bad banner'])(
    'selects a complete toolchain for %s', async mode => {
      const dir = await mkdtemp(join(tmpdir(), 'scene-probe-'));
      const outPath = join(dir, 'clip.mp4');
      const calls: string[][] = [];
      const legacy = 'C:/ImageMagick/convert.exe';
      const convertBin = ['legacy', 'missing identify', 'bad banner'].includes(mode) ? legacy
        : mode === 'explicit system' ? 'C:/Windows/System32/convert.exe' : mode === 'bare convert' ? 'convert' : undefined;
      const identifyBin = mode === 'identify magick' ? 'magick' : undefined;
      const spawn = ((cmd: string, args: string[]) => {
        calls.push([cmd, ...args]);
        if (mode === 'throwing probe' && args.includes('-version')) throw new Error('unavailable');
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
        setImmediate(() => {
          if (args.includes('-version')) {
            if ((cmd === 'magick') !== (mode === 'magick' || mode === 'identify magick') || (mode === 'missing identify' && cmd === 'identify')) {
              child.emit('error', new Error('missing'));
              return;
            }
            child.stdout.emit('data', mode === 'bad banner' && cmd === legacy ? 'Windows utility' : 'Version: ImageMagick 7');
          } else if (cmd === 'ffprobe') {
            child.stdout.emit('data', '{"format":{"duration":"1"},"streams":[{"codec_type":"video"}]}');
          } else if (args.includes('-format')) child.stdout.emit('data', '100 80');
          else if (args.at(-1) === outPath) writeFileSync(outPath, 'mock clip');
          child.emit('close', 0);
        });
        return child;
      }) as never;
      try {
        vi.stubGlobal('process', Object.defineProperty(Object.create(process), 'platform', { value: 'win32' }));
        const result = await renderScene({
          id: 'probe', title: 'Card', duration: 1, outPath, visual: { kind: 'image', imagePath: 'photo.png' },
        }, { spawn, convertBin, identifyBin });
        expect(result.ok, result.error).toBe(true);
        const probes = calls.filter(args => args.includes('-version'));
        if (mode === 'missing identify') expect(probes).toEqual([['identify', '-version']]);
        if (mode === 'legacy' || mode === 'bad banner') expect(probes).toEqual([['identify', '-version'], [legacy, '-version']]);
        if (mode === 'identify magick') expect(probes).toContainEqual(['magick', 'identify', '-version']);
        expect(calls.some(([bin]) => bin === 'convert' || bin === 'C:/Windows/System32/convert.exe')).toBe(false);
        const work = calls.filter(args => !args.includes('-version'));
        if (mode === 'magick' || mode === 'identify magick' || mode === 'legacy') {
          expect(work[0]?.slice(0, 2)).toEqual([mode === 'legacy' ? legacy : 'magick', 'photo.png']);
          expect(work[1]?.slice(0, -1)).toEqual([...(mode === 'legacy' ? [] : ['magick']), 'identify', '-format', '%w %h']);
          if (mode === 'legacy') expect(calls).toContainEqual(['identify', '-version']);
        } else {
          expect(work.map(call => call[0])).toEqual(['ffmpeg', 'ffmpeg', 'ffprobe']);
        }
      } finally {
        vi.unstubAllGlobals();
        await rm(dir, { recursive: true, force: true });
      }
    });
});

describe('renderScene — injected artifact guards', () => {
  it('fails when ffmpeg exits 0 without creating the scene clip', async () => {
    const dir = await mkdtemp(join(repoScratchRoot(process.cwd()), '.scene-render-'));
    try {
      const fakeSpawn = ((_cmd: string) => {
        const child = new EventEmitter() as unknown as {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => void;
          on: EventEmitter['on'];
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => undefined;
        setImmediate(() => child.emit('close', 0));
        return child;
      }) as never;
      const outPath = join(dir, 'missing.mp4');
      const result = await renderScene(
        {
          id: 'missing',
          title: 'Missing',
          duration: 3,
          visual: { kind: 'text' },
          outPath,
        },
        { noImageMagick: true, workDir: dir, spawn: fakeSpawn },
      );
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/output|artifact|clip/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('fails when requested subtitles cannot be written', async () => {
    const dir = await mkdtemp(join(repoScratchRoot(process.cwd()), '.scene-subtitles-'));
    try {
      await mkdir(join(dir, 'captions.ass'));
      const seen: string[][] = [];
      const fakeSpawn = ((_cmd: string, args: string[]) => {
        seen.push(args);
        const child = new EventEmitter() as unknown as {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => void;
          on: EventEmitter['on'];
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => undefined;
        setImmediate(() => child.emit('close', 0));
        return child;
      }) as never;
      const result = await renderScene(
        {
          id: 'captions',
          title: 'Captions',
          narrationText: 'A caption that must be present',
          narrationWav: join(dir, 'narration.wav'),
          subtitles: true,
          duration: 3,
          visual: { kind: 'text' },
          outPath: join(dir, 'scene.mp4'),
        },
        { noImageMagick: true, workDir: dir, spawn: fakeSpawn },
      );
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/subtitle|caption/i);
      expect(seen.some((args) => args.includes('-filter_complex'))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
