/**
 * BlenderProc & headless Blender render wrappers — the "simulate" and asset-QA
 * legs of Code Buddy's vision pipeline.
 *
 * 1. `renderScenes` drives BlenderProc2 headless in a subprocess to render a batch
 *    of domain-randomized scenes AND their exact COCO ground truth.
 * 2. `renderBlenderFramedPreview` drives headless `blender -b --factory-startup`
 *    with `scripts/blenderproc/framing.py` to frame cameras on the largest meshes
 *    covering `volumeShare` (validated JSON default: 0.95) of total volume — so
 *    thin antennas or cables never zoom out the shot — and copies PBR `Base Color`
 *    to `diffuse_color` before Workbench renders.
 *
 * Portions of the volume-quantile framing and Workbench color sync are adapted
 * under the MIT License from `genex-games/genex-desktop` (Copyright (c) 2026
 * genex.games; see `THIRD_PARTY_NOTICES.md`).
 *
 * @module tools/vision/blender-render
 */

import { spawn as realSpawn, type SpawnOptions } from 'child_process';
import { mkdir, access } from 'fs/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import {
  resolveBlenderFramingConfig,
  type Vec3Tuple,
} from '../../config/blender-framing-config.js';
import { logger } from '../../utils/logger.js';

export interface BlenderRenderOptions {
  /** Path to the BlenderProc python scene script (see scripts/blenderproc/scene.py). */
  script: string;
  /** Directory of downloaded 3D assets (glb/blend/hdri) the script populates scenes from. */
  assetsDir: string;
  /** Output directory — `images/` + `coco_annotations.json` are written here. */
  outDir: string;
  /** How many scenes to render (clamped ≥1). */
  count: number;
  /** Deterministic seed for domain randomization (reproducible batches). */
  seed?: number;
  /** Render width in px (default 640, YOLO-friendly). */
  width?: number;
  /** Render height in px (default 480). */
  height?: number;
  /**
   * GPU device types the script should try, in order, before falling back to
   * CPU (default `['CUDA','HIP']`). Passed through as a hint; the script owns
   * the actual `RendererUtility.set_render_devices` cascade.
   */
  devices?: string[];
  /** Optional cumulative volume share in (0, 1] validated against blender-framing.json. */
  volumeShare?: number;
  /** Optional camera frustum margin >= 1 validated against blender-framing.json. */
  cameraMargin?: number;
}

export interface BlenderRenderDeps {
  /** Injectable spawn (tests). */
  spawn?: typeof realSpawn;
  /** BlenderProc CLI (default `blenderproc`; on GPU_NODE/Windows may be `blenderproc.exe`). */
  blenderprocBin?: string;
  /** Injectable "does this path exist" (default fs.access). */
  exists?: (p: string) => Promise<boolean>;
  /** Injectable directory creation (default fs.mkdir recursive). */
  mkdir?: (dir: string) => Promise<void>;
  /** Timeout for the whole batch (ms, default 30 min). */
  timeoutMs?: number;
}

export interface BlenderRenderResult {
  ok: boolean;
  /** Directory the rendered images landed in (`<outDir>/images`). */
  imagesDir: string;
  /** The COCO ground-truth file (`<outDir>/coco_annotations.json`). */
  cocoPath: string;
  error?: string;
}

export interface BlenderFramedPreviewOptions {
  /** Destination PNG file path. */
  outPath: string;
  /** Optional Python builder script executed inside an empty Blender scene. */
  pythonScript?: string;
  /** Optional 3D model (.glb/.gltf/.blend/.obj) imported before framing. */
  inputModelPath?: string;
  /** Render engine (`WORKBENCH` copies Base Color -> diffuse_color; default `WORKBENCH`). */
  engine?: 'WORKBENCH' | 'CYCLES';
  /** Also render `<out>-front.png` from the front direction. */
  renderFrontView?: boolean;
  /** Override width in px (defaults to `previewResolution[0]` in blender-framing.json). */
  width?: number;
  /** Override height in px (defaults to `previewResolution[1]` in blender-framing.json). */
  height?: number;
  /** Override cumulative mesh volume share in (0, 1] (validated). */
  volumeShare?: number;
  /** Override camera margin >= 1 (validated). */
  cameraMargin?: number;
  /** Copy PBR Base Color to Workbench diffuse_color before rendering (default true). */
  syncWorkbenchColors?: boolean;
}

export interface BlenderFramedPreviewDeps {
  spawn?: typeof realSpawn;
  blenderBin?: string;
  framingScriptPath?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface BlenderFramedPreviewResult {
  ok: boolean;
  renders: string[];
  cameraDistance?: number;
  framedSize?: Vec3Tuple;
  totalSize?: Vec3Tuple;
  keptMeshes?: string[];
  excludedMeshes?: string[];
  colorMode?: 'MATERIAL' | 'TEXTURE';
  copiedMaterials?: string[];
  zeroVolumeFallback?: boolean;
  message?: string;
  error?: string;
}

const FRAMING_RESULT_PREFIX = 'CODEBUDDY_BLENDER_FRAMING ';
const DEFAULT_FRAMING_SCRIPT = fileURLToPath(
  new URL('../../../scripts/blenderproc/framing.py', import.meta.url),
);

/**
 * Build the `blenderproc run …` argv. Pure + deterministic so it's unit-testable
 * without BlenderProc installed. The scene script receives its params after `--`.
 */
export function buildBlenderProcArgs(o: BlenderRenderOptions): string[] {
  const args = [
    'run',
    o.script,
    '--',
    '--assets',
    o.assetsDir,
    '--out',
    o.outDir,
    '--count',
    String(Math.max(1, Math.round(o.count))),
  ];
  if (o.seed !== undefined) args.push('--seed', String(o.seed));
  if (o.width) args.push('--width', String(o.width));
  if (o.height) args.push('--height', String(o.height));
  if (o.devices?.length) args.push('--devices', o.devices.join(','));
  if (o.volumeShare !== undefined || o.cameraMargin !== undefined) {
    const validated = resolveBlenderFramingConfig({
      ...(o.volumeShare !== undefined ? { volumeShare: o.volumeShare } : {}),
      ...(o.cameraMargin !== undefined ? { cameraMargin: o.cameraMargin } : {}),
    });
    if (o.volumeShare !== undefined) {
      args.push('--volume-share', String(validated.volumeShare));
    }
    if (o.cameraMargin !== undefined) {
      args.push('--camera-margin', String(validated.cameraMargin));
    }
  }
  return args;
}

/**
 * Build the headless `blender -b --factory-startup …` argv using validated
 * thresholds from `src/config/defaults/blender-framing.json`.
 */
export function buildBlenderFramedPreviewArgs(
  options: BlenderFramedPreviewOptions,
  framingScriptPath: string = DEFAULT_FRAMING_SCRIPT,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const config = resolveBlenderFramingConfig(
    {
      ...(options.volumeShare !== undefined ? { volumeShare: options.volumeShare } : {}),
      ...(options.cameraMargin !== undefined ? { cameraMargin: options.cameraMargin } : {}),
      ...(options.width !== undefined && options.height !== undefined
        ? { previewResolution: [options.width, options.height] }
        : {}),
    },
    env,
  );

  const width = options.width ?? config.previewResolution[0];
  const height = options.height ?? config.previewResolution[1];
  const engine = options.engine ?? 'WORKBENCH';

  const args = [
    '-b',
    '--factory-startup',
    '-noaudio',
    '--python-exit-code',
    '1',
    '--python',
    framingScriptPath,
    '--',
    '--out',
    options.outPath,
    '--engine',
    engine,
    '--width',
    String(width),
    '--height',
    String(height),
    '--volume-share',
    String(config.volumeShare),
    '--camera-margin',
    String(config.cameraMargin),
  ];

  if (options.pythonScript) args.push('--script', options.pythonScript);
  if (options.inputModelPath) args.push('--input', options.inputModelPath);
  if (options.renderFrontView) args.push('--front');
  if (options.syncWorkbenchColors === false) args.push('--no-color-sync');

  return args;
}

async function defaultExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Run a subprocess to completion, resolving its exit code, stdout, and stderr. */
function runProc(
  spawn: typeof realSpawn,
  bin: string,
  args: string[],
  opts: SpawnOptions,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      resolve({
        code: null,
        stdout,
        stderr: `${stderr}\n[blender-render] timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);
    child.stdout?.on('data', (c: Buffer) => {
      const text = c.toString();
      stdout += text;
      const line = text.trim();
      if (line) logger.debug(`blender: ${line}`);
    });
    child.stderr?.on('data', (c: Buffer) => {
      stderr += c.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Render a batch of scenes with BlenderProc and confirm the COCO ground truth
 * was produced. Fail-open: any error (BlenderProc missing, script crash, no
 * output) returns `{ ok:false, error }` — the caller decides, nothing throws.
 */
export async function renderScenes(
  o: BlenderRenderOptions,
  deps: BlenderRenderDeps = {},
): Promise<BlenderRenderResult> {
  const spawn = deps.spawn ?? realSpawn;
  const bin = deps.blenderprocBin ?? 'blenderproc';
  const exists = deps.exists ?? defaultExists;
  const mkdirFn =
    deps.mkdir ??
    (async (dir: string) => {
      await mkdir(dir, { recursive: true });
    });
  const timeoutMs = deps.timeoutMs ?? 30 * 60 * 1000;
  const imagesDir = join(o.outDir, 'images');
  const cocoPath = join(o.outDir, 'coco_annotations.json');

  try {
    await mkdirFn(o.outDir);
    const args = buildBlenderProcArgs(o);
    logger.info(`blender-render: ${bin} ${args.join(' ')}`);
    const headlessEnv: NodeJS.ProcessEnv = { ...process.env, DISPLAY: '', WAYLAND_DISPLAY: '' };
    const { code, stderr } = await runProc(
      spawn,
      bin,
      args,
      { cwd: o.outDir, env: headlessEnv },
      timeoutMs,
    );
    if (code !== 0) {
      return {
        ok: false,
        imagesDir,
        cocoPath,
        error: `blenderproc exited ${code}: ${stderr.trim().slice(-500)}`,
      };
    }
    if (!(await exists(cocoPath))) {
      return { ok: false, imagesDir, cocoPath, error: `no coco_annotations.json at ${cocoPath}` };
    }
    return { ok: true, imagesDir, cocoPath };
  } catch (err) {
    return {
      ok: false,
      imagesDir,
      cocoPath,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function parseFramingStdout(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim() ?? '';
    if (line.startsWith(FRAMING_RESULT_PREFIX)) {
      try {
        return JSON.parse(line.slice(FRAMING_RESULT_PREFIX.length)) as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Run headless Blender (`blender -b --factory-startup`) with volume-quantile
 * camera framing (default 95% from `blender-framing.json`) and Workbench
 * `Base Color` -> `diffuse_color` sync. Strips `DISPLAY`/`WAYLAND_DISPLAY` so
 * headless jobs never touch an operator display. Never throws.
 */
export async function renderBlenderFramedPreview(
  options: BlenderFramedPreviewOptions,
  deps: BlenderFramedPreviewDeps = {},
): Promise<BlenderFramedPreviewResult> {
  const spawn = deps.spawn ?? realSpawn;
  const bin = deps.blenderBin ?? 'blender';
  const scriptPath = deps.framingScriptPath ?? DEFAULT_FRAMING_SCRIPT;
  const timeoutMs = deps.timeoutMs ?? 2 * 60 * 1000;
  const baseEnv = deps.env ?? process.env;
  const headlessEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    DISPLAY: '',
    WAYLAND_DISPLAY: '',
  };

  try {
    const args = buildBlenderFramedPreviewArgs(options, scriptPath, headlessEnv);
    const { code, stdout, stderr } = await runProc(
      spawn,
      bin,
      args,
      { env: headlessEnv },
      timeoutMs,
    );
    const parsed = parseFramingStdout(stdout);

    if (parsed && parsed.ok === true) {
      return {
        ok: true,
        renders: Array.isArray(parsed.renders) ? (parsed.renders as string[]) : [options.outPath],
        ...(typeof parsed.cameraDistance === 'number'
          ? { cameraDistance: parsed.cameraDistance }
          : {}),
        ...(Array.isArray(parsed.framedSize) && parsed.framedSize.length === 3
          ? { framedSize: parsed.framedSize as unknown as Vec3Tuple }
          : {}),
        ...(Array.isArray(parsed.totalSize) && parsed.totalSize.length === 3
          ? { totalSize: parsed.totalSize as unknown as Vec3Tuple }
          : {}),
        ...(Array.isArray(parsed.keptMeshes)
          ? { keptMeshes: parsed.keptMeshes as string[] }
          : {}),
        ...(Array.isArray(parsed.excludedMeshes)
          ? { excludedMeshes: parsed.excludedMeshes as string[] }
          : {}),
        ...(parsed.colorMode === 'MATERIAL' || parsed.colorMode === 'TEXTURE'
          ? { colorMode: parsed.colorMode }
          : {}),
        ...(Array.isArray(parsed.copiedMaterials)
          ? { copiedMaterials: parsed.copiedMaterials as string[] }
          : {}),
        ...(typeof parsed.zeroVolumeFallback === 'boolean'
          ? { zeroVolumeFallback: parsed.zeroVolumeFallback }
          : {}),
        ...(typeof parsed.message === 'string' ? { message: parsed.message } : {}),
      };
    }

    const parsedError =
      parsed && typeof parsed.error === 'string' ? parsed.error : undefined;
    return {
      ok: false,
      renders: [],
      error:
        parsedError ??
        `blender exited ${code}: ${(stderr || stdout).trim().slice(-500) || 'no framing output'}`,
    };
  } catch (err) {
    return {
      ok: false,
      renders: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
