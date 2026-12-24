/**
 * Validated configuration loader for headless Blender camera framing and
 * Workbench material color synchronization. Keeps numeric thresholds out of code.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';
import bundled from './defaults/blender-framing.json' with { type: 'json' };

export type Vec3Tuple = readonly [number, number, number];
export type RgbaTuple = readonly [number, number, number, number];
export type ResolutionTuple = readonly [number, number];

export interface BlenderFramingConfig {
  /** Cumulative mesh volume share to fit inside the camera frame, in (0, 1]. */
  volumeShare: number;
  /** Frustum safety multiplier applied to framed box corners, >= 1. */
  cameraMargin: number;
  /** Minimum bounding-box extent used when meshes collapse to a point, > 0. */
  minExtent: number;
  /** Default Blender viewport RGBA color before any user override. */
  defaultViewportColor: RgbaTuple;
  /** Component-wise tolerance when comparing viewport RGBA colors. */
  viewportColorTolerance: number;
  /** Maximum upstream shader links traversed to locate an image texture. */
  maxTextureLinks: number;
  /** Default [width, height] in pixels for headless preview renders. */
  previewResolution: ResolutionTuple;
  /** Non-zero camera direction vector for the 3/4 view. */
  threeQuarterDirection: Vec3Tuple;
  /** Non-zero camera direction vector for the front view. */
  frontDirection: Vec3Tuple;
}

const ALLOWED_KEYS = new Set([
  'volumeShare',
  'cameraMargin',
  'minExtent',
  'defaultViewportColor',
  'viewportColorTolerance',
  'maxTextureLinks',
  'previewResolution',
  'threeQuarterDirection',
  'frontDirection',
  'note',
]);

function expectRecord(value: unknown, where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid Blender framing config: ${where} must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Invalid Blender framing config: unknown field "${key}"`);
    }
  }
  return record;
}

function expectFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid Blender framing config: "${field}" must be a finite number`);
  }
  return value;
}

function parseDirection(value: unknown, field: string): Vec3Tuple {
  if (!Array.isArray(value) || value.length !== 3) {
    throw new Error(`Invalid Blender framing config: "${field}" must be a [x, y, z] tuple`);
  }
  const x = expectFiniteNumber(value[0], `${field}[0]`);
  const y = expectFiniteNumber(value[1], `${field}[1]`);
  const z = expectFiniteNumber(value[2], `${field}[2]`);
  if (Math.hypot(x, y, z) <= 1e-9) {
    throw new Error(`Invalid Blender framing config: "${field}" cannot be the zero vector`);
  }
  return [x, y, z];
}

function parseRgba(value: unknown, field: string): RgbaTuple {
  if (!Array.isArray(value) || value.length !== 4) {
    throw new Error(`Invalid Blender framing config: "${field}" must be a [r, g, b, a] tuple`);
  }
  const r = expectFiniteNumber(value[0], `${field}[0]`);
  const g = expectFiniteNumber(value[1], `${field}[1]`);
  const b = expectFiniteNumber(value[2], `${field}[2]`);
  const a = expectFiniteNumber(value[3], `${field}[3]`);
  for (const [idx, channel] of [r, g, b, a].entries()) {
    if (channel < 0 || channel > 1) {
      throw new Error(`Invalid Blender framing config: "${field}[${idx}]" must be in [0, 1]`);
    }
  }
  return [r, g, b, a];
}

function parseResolution(value: unknown, field: string): ResolutionTuple {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new Error(`Invalid Blender framing config: "${field}" must be a [width, height] tuple`);
  }
  const width = expectFiniteNumber(value[0], `${field}[0]`);
  const height = expectFiniteNumber(value[1], `${field}[1]`);
  if (!Number.isInteger(width) || width < 8 || width > 8192) {
    throw new Error(`Invalid Blender framing config: "${field}[0]" must be an integer in [8, 8192]`);
  }
  if (!Number.isInteger(height) || height < 8 || height > 8192) {
    throw new Error(`Invalid Blender framing config: "${field}[1]" must be an integer in [8, 8192]`);
  }
  return [width, height];
}

export function parseBlenderFramingConfig(value: unknown): BlenderFramingConfig {
  const root = expectRecord(value, 'root');
  if (root.note !== undefined && (typeof root.note !== 'string' || !root.note.trim())) {
    throw new Error('Invalid Blender framing config: "note" must be a non-empty string');
  }

  const volumeShare = expectFiniteNumber(root.volumeShare, 'volumeShare');
  if (volumeShare <= 0 || volumeShare > 1) {
    throw new Error('Invalid Blender framing config: "volumeShare" must be in (0, 1]');
  }

  const cameraMargin = expectFiniteNumber(root.cameraMargin, 'cameraMargin');
  if (cameraMargin < 1 || cameraMargin > 10) {
    throw new Error('Invalid Blender framing config: "cameraMargin" must be in [1, 10]');
  }

  const minExtent = expectFiniteNumber(root.minExtent, 'minExtent');
  if (minExtent <= 0 || minExtent > 100) {
    throw new Error('Invalid Blender framing config: "minExtent" must be in (0, 100]');
  }

  const viewportColorTolerance = expectFiniteNumber(
    root.viewportColorTolerance,
    'viewportColorTolerance',
  );
  if (viewportColorTolerance < 0 || viewportColorTolerance > 0.5) {
    throw new Error(
      'Invalid Blender framing config: "viewportColorTolerance" must be in [0, 0.5]',
    );
  }

  const maxTextureLinks = expectFiniteNumber(root.maxTextureLinks, 'maxTextureLinks');
  if (!Number.isInteger(maxTextureLinks) || maxTextureLinks < 0 || maxTextureLinks > 32) {
    throw new Error(
      'Invalid Blender framing config: "maxTextureLinks" must be an integer in [0, 32]',
    );
  }

  return {
    volumeShare,
    cameraMargin,
    minExtent,
    defaultViewportColor: parseRgba(root.defaultViewportColor, 'defaultViewportColor'),
    viewportColorTolerance,
    maxTextureLinks,
    previewResolution: parseResolution(root.previewResolution, 'previewResolution'),
    threeQuarterDirection: parseDirection(root.threeQuarterDirection, 'threeQuarterDirection'),
    frontDirection: parseDirection(root.frontDirection, 'frontDirection'),
  };
}

export function loadBlenderFramingConfig(
  env: NodeJS.ProcessEnv = process.env,
): BlenderFramingConfig {
  const defaults = parseBlenderFramingConfig(bundled);
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const overlayPath = join(home, '.codebuddy', 'config', 'blender-framing.json');
  try {
    return parseBlenderFramingConfig(JSON.parse(readFileSync(overlayPath, 'utf8')));
  } catch (error) {
    if (!isMissingConfigFile(overlayPath, error)) {
      logger.warn(
        `Blender framing config overlay ignored: ${overlayPath} (${(error as Error).message})`,
      );
    }
    return defaults;
  }
}

export function resolveBlenderFramingConfig(
  overrides?: Partial<BlenderFramingConfig>,
  env: NodeJS.ProcessEnv = process.env,
): BlenderFramingConfig {
  const base = loadBlenderFramingConfig(env);
  if (!overrides) {
    return base;
  }
  const merged: Record<string, unknown> = { ...base };
  for (const [key, val] of Object.entries(overrides)) {
    if (val !== undefined) {
      merged[key] = val;
    }
  }
  return parseBlenderFramingConfig(merged);
}
