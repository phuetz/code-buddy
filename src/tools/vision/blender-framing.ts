/**
 * Volume-quantile camera framing and Workbench viewport material color sync.
 *
 * Adapts and hardens the cumulative-volume framing geometry and PBR Base Color
 * -> Workbench `diffuse_color` sync concept from `genex-games/genex-desktop`
 * (`src/plugins/blender/wrapper.ts`, MIT License, Copyright (c) 2026 genex.games;
 * see THIRD_PARTY_NOTICES.md). All thresholds are loaded from validated JSON
 * configuration (`src/config/defaults/blender-framing.json`) — never hardcoded.
 */
import {
  resolveBlenderFramingConfig,
  type BlenderFramingConfig,
  type RgbaTuple,
  type Vec3Tuple,
} from '../../config/blender-framing-config.js';

export interface Bounds3D {
  min: Vec3Tuple;
  max: Vec3Tuple;
}

export interface MeshVolumeSample {
  name: string;
  volume: number;
  bounds: Bounds3D;
}

export type FramingFailureCode = 'NO_MESH_OBJECTS' | 'INVALID_BOUNDS' | 'INVALID_CONFIG';

export type FramingSelectionResult =
  | {
      ok: true;
      framedBounds: Bounds3D;
      totalBounds: Bounds3D;
      keptMeshes: string[];
      excludedMeshes: string[];
      totalVolume: number;
      coveredVolume: number;
      volumeShareUsed: number;
      zeroVolumeFallback: boolean;
      degenerateBoundsFallback: boolean;
      message: string;
    }
  | {
      ok: false;
      code: FramingFailureCode;
      message: string;
    };

export interface CameraPoseOptions {
  direction?: Vec3Tuple;
  /** Horizontal camera field-of-view in radians (defaults to standard 50mm on 36mm sensor). */
  horizontalFovRad?: number;
  width?: number;
  height?: number;
  cameraMargin?: number;
  minExtent?: number;
  env?: NodeJS.ProcessEnv;
}

export type CameraPoseResult =
  | {
      ok: true;
      center: Vec3Tuple;
      location: Vec3Tuple;
      direction: Vec3Tuple;
      distance: number;
      extent: number;
      clipStart: number;
      clipEnd: number;
      degenerateBoundsFallback: boolean;
    }
  | {
      ok: false;
      code: FramingFailureCode;
      message: string;
    };

export interface WorkbenchMaterialSample {
  name: string;
  baseColor?: readonly number[] | null;
  diffuseColor?: readonly number[] | null;
  hasImageTexture?: boolean;
}

export interface WorkbenchColorSyncResult {
  colorType: 'MATERIAL' | 'TEXTURE';
  materials: Array<{
    name: string;
    diffuseColor: RgbaTuple;
    copiedFromBaseColor: boolean;
    usesTexture: boolean;
  }>;
  copiedCount: number;
}

const DEFAULT_BLENDER_FOV_RAD = 2 * Math.atan(18 / 50); // 36mm sensor, 50mm focal length (~39.6 deg)

function validateBounds(bounds: Bounds3D, label: string): string | null {
  for (let axis = 0; axis < 3; axis++) {
    const lo = bounds.min[axis];
    const hi = bounds.max[axis];
    if (
      typeof lo !== 'number' ||
      typeof hi !== 'number' ||
      !Number.isFinite(lo) ||
      !Number.isFinite(hi)
    ) {
      return `Invalid bounds on "${label}": coordinates must be finite numbers`;
    }
    if (lo > hi) {
      return `Invalid bounds on "${label}": min[${axis}] (${lo}) exceeds max[${axis}] (${hi})`;
    }
  }
  return null;
}

function unionBounds(list: readonly Bounds3D[]): Bounds3D {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (const b of list) {
    if (b.min[0] < minX) minX = b.min[0];
    if (b.min[1] < minY) minY = b.min[1];
    if (b.min[2] < minZ) minZ = b.min[2];
    if (b.max[0] > maxX) maxX = b.max[0];
    if (b.max[1] > maxY) maxY = b.max[1];
    if (b.max[2] > maxZ) maxZ = b.max[2];
  }

  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

function boundingBoxVolume(b: Bounds3D): number {
  return (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]);
}

function maxAxisSpan(b: Bounds3D): number {
  return Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
}

/**
 * Sort scene meshes by descending closed volume and accumulate bounds until
 * `config.volumeShare` (validated JSON default: 0.95) of total volume is framed.
 */
export function selectFramedMeshesByVolume(
  meshes: readonly MeshVolumeSample[],
  overrides?: Partial<BlenderFramingConfig>,
  env?: NodeJS.ProcessEnv,
): FramingSelectionResult {
  let config: BlenderFramingConfig;
  try {
    config = resolveBlenderFramingConfig(overrides, env);
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (meshes.length === 0) {
    return {
      ok: false,
      code: 'NO_MESH_OBJECTS',
      message: 'Cannot frame camera: scene contains no mesh objects.',
    };
  }

  const normalized: Array<{
    name: string;
    volume: number;
    bboxVolume: number;
    bounds: Bounds3D;
    index: number;
  }> = [];

  for (let i = 0; i < meshes.length; i++) {
    const sample = meshes[i];
    if (!sample) continue;
    const err = validateBounds(sample.bounds, sample.name || `mesh#${i}`);
    if (err) {
      return { ok: false, code: 'INVALID_BOUNDS', message: err };
    }
    const safeVolume =
      typeof sample.volume === 'number' && Number.isFinite(sample.volume) && sample.volume > 0
        ? sample.volume
        : 0;
    normalized.push({
      name: sample.name,
      volume: safeVolume,
      bboxVolume: boundingBoxVolume(sample.bounds),
      bounds: sample.bounds,
      index: i,
    });
  }

  const totalBounds = unionBounds(normalized.map((m) => m.bounds));
  const totalVolume = normalized.reduce((sum, m) => sum + m.volume, 0);

  const sorted = [...normalized].sort((a, b) => {
    if (b.volume !== a.volume) return b.volume - a.volume;
    if (b.bboxVolume !== a.bboxVolume) return b.bboxVolume - a.bboxVolume;
    return a.index - b.index;
  });

  if (totalVolume <= 0) {
    const degenerate = maxAxisSpan(totalBounds) <= 0;
    return {
      ok: true,
      framedBounds: totalBounds,
      totalBounds,
      keptMeshes: sorted.map((m) => m.name),
      excludedMeshes: [],
      totalVolume: 0,
      coveredVolume: 0,
      volumeShareUsed: config.volumeShare,
      zeroVolumeFallback: true,
      degenerateBoundsFallback: degenerate,
      message:
        'All meshes reported zero closed volume (planar or open geometry); framed full valid mesh bounds.',
    };
  }

  const targetVolume = totalVolume * config.volumeShare;
  const epsilon = totalVolume * 1e-12;
  const kept: typeof sorted = [];
  const excluded: typeof sorted = [];
  let coveredVolume = 0;

  for (const item of sorted) {
    if (kept.length === 0 || coveredVolume + epsilon < targetVolume) {
      kept.push(item);
      coveredVolume += item.volume;
    } else {
      excluded.push(item);
    }
  }

  const framedBounds = unionBounds(kept.map((m) => m.bounds));
  const degenerate = maxAxisSpan(framedBounds) <= 0;

  return {
    ok: true,
    framedBounds,
    totalBounds,
    keptMeshes: kept.map((m) => m.name),
    excludedMeshes: excluded.map((m) => m.name),
    totalVolume,
    coveredVolume,
    volumeShareUsed: config.volumeShare,
    zeroVolumeFallback: false,
    degenerateBoundsFallback: degenerate,
    message: `Framed ${kept.length}/${sorted.length} mesh(es) covering ${((coveredVolume / totalVolume) * 100).toFixed(1)}% of total volume.`,
  };
}

function dot(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function normalizeVec(v: Vec3Tuple): Vec3Tuple | null {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (!Number.isFinite(len) || len <= 1e-12) return null;
  return [v[0] / len, v[1] / len, v[2] / len];
}

/**
 * Fit a perspective camera along `direction` from the box center so all 8 corners
 * of `bounds` lie inside the frustum with `cameraMargin` headroom.
 */
export function computeCameraPoseForBounds(
  bounds: Bounds3D,
  options: CameraPoseOptions = {},
): CameraPoseResult {
  const boundsErr = validateBounds(bounds, 'framedBounds');
  if (boundsErr) {
    return { ok: false, code: 'INVALID_BOUNDS', message: boundsErr };
  }

  let config: BlenderFramingConfig;
  try {
    config = resolveBlenderFramingConfig(
      {
        ...(options.cameraMargin !== undefined ? { cameraMargin: options.cameraMargin } : {}),
        ...(options.minExtent !== undefined ? { minExtent: options.minExtent } : {}),
      },
      options.env,
    );
  } catch (err) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const rawDir = options.direction ?? config.threeQuarterDirection;
  const camBack = normalizeVec(rawDir);
  if (!camBack) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: 'Invalid camera direction: vector norm must be non-zero',
    };
  }

  const width = options.width ?? config.previewResolution[0];
  const height = options.height ?? config.previewResolution[1];
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: 'Invalid camera resolution: width and height must be positive numbers',
    };
  }

  const fov = options.horizontalFovRad ?? DEFAULT_BLENDER_FOV_RAD;
  if (!Number.isFinite(fov) || fov <= 1e-4 || fov >= Math.PI - 1e-4) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      message: 'Invalid horizontalFovRad: must be in (0, pi)',
    };
  }

  // Orthonormal camera basis matching Blender's `to_track_quat('Z', 'Y')` (+Z points toward viewer).
  const worldUp: Vec3Tuple = Math.abs(camBack[2]) > 0.9999 ? [0, 1, 0] : [0, 0, 1];
  const camRight = normalizeVec(cross(worldUp, camBack)) ?? [1, 0, 0];
  const camUp = normalizeVec(cross(camBack, camRight)) ?? [0, 0, 1];

  const center: Vec3Tuple = [
    (bounds.min[0] + bounds.max[0]) / 2,
    (bounds.min[1] + bounds.max[1]) / 2,
    (bounds.min[2] + bounds.max[2]) / 2,
  ];

  const rawSpan = maxAxisSpan(bounds);
  const degenerateBoundsFallback = rawSpan <= 0;
  const extent = Math.max(rawSpan, config.minExtent);

  const tanH = Math.tan(fov / 2);
  const tanV = tanH * (height / width);

  let distance = extent / (2 * Math.min(tanH, tanV)) * config.cameraMargin;
  if (rawSpan > 0) {
    distance = extent;
    const xs = [bounds.min[0], bounds.max[0]];
    const ys = [bounds.min[1], bounds.max[1]];
    const zs = [bounds.min[2], bounds.max[2]];
    for (const x of xs) {
      for (const y of ys) {
        for (const z of zs) {
          const rel: Vec3Tuple = [x - center[0], y - center[1], z - center[2]];
          const localX = dot(rel, camRight);
          const localY = dot(rel, camUp);
          const localZ = dot(rel, camBack);
          const reqH = localZ + (Math.abs(localX) * config.cameraMargin) / tanH;
          const reqV = localZ + (Math.abs(localY) * config.cameraMargin) / tanV;
          distance = Math.max(distance, reqH, reqV);
        }
      }
    }
  }

  const location: Vec3Tuple = [
    center[0] + camBack[0] * distance,
    center[1] + camBack[1] * distance,
    center[2] + camBack[2] * distance,
  ];

  return {
    ok: true,
    center,
    location,
    direction: camBack,
    distance,
    extent,
    clipStart: Math.max(0.01, distance * 0.01),
    clipEnd: Math.max(distance * 10, 100),
    degenerateBoundsFallback,
  };
}

export function frameSceneCamera(
  meshes: readonly MeshVolumeSample[],
  options: CameraPoseOptions & { volumeShare?: number } = {},
):
  | {
      ok: true;
      selection: Extract<FramingSelectionResult, { ok: true }>;
      pose: Extract<CameraPoseResult, { ok: true }>;
    }
  | { ok: false; code: FramingFailureCode; message: string } {
  const selection = selectFramedMeshesByVolume(
    meshes,
    options.volumeShare !== undefined ? { volumeShare: options.volumeShare } : undefined,
    options.env,
  );
  if (!selection.ok) {
    return selection;
  }
  const pose = computeCameraPoseForBounds(selection.framedBounds, options);
  if (!pose.ok) {
    return pose;
  }
  return { ok: true, selection, pose };
}

function normalizeRgba(color: readonly number[] | null | undefined): RgbaTuple | null {
  if (!color || (color.length !== 3 && color.length !== 4)) return null;
  const r = color[0];
  const g = color[1];
  const b = color[2];
  const a = color.length === 4 ? color[3] : 1.0;
  if (
    typeof r !== 'number' ||
    typeof g !== 'number' ||
    typeof b !== 'number' ||
    typeof a !== 'number' ||
    !Number.isFinite(r) ||
    !Number.isFinite(g) ||
    !Number.isFinite(b) ||
    !Number.isFinite(a)
  ) {
    return null;
  }
  return [
    Math.min(1, Math.max(0, r)),
    Math.min(1, Math.max(0, g)),
    Math.min(1, Math.max(0, b)),
    Math.min(1, Math.max(0, a)),
  ];
}

function isDefaultViewportColor(color: RgbaTuple, config: BlenderFramingConfig): boolean {
  const def = config.defaultViewportColor;
  const tol = config.viewportColorTolerance;
  return (
    Math.abs(color[0] - def[0]) <= tol &&
    Math.abs(color[1] - def[1]) <= tol &&
    Math.abs(color[2] - def[2]) <= tol &&
    Math.abs(color[3] - def[3]) <= tol
  );
}

/**
 * Synchronize shader `Base Color` to material `diffuse_color` (4-float RGBA) for
 * Blender Workbench renders, preserving any viewport color already customized by
 * the author and switching to `TEXTURE` mode when an upstream image texture is bound.
 */
export function syncWorkbenchMaterialColors(
  materials: readonly WorkbenchMaterialSample[],
  overrides?: Partial<BlenderFramingConfig>,
  env?: NodeJS.ProcessEnv,
): WorkbenchColorSyncResult {
  const config = resolveBlenderFramingConfig(overrides, env);
  let anyTextured = false;
  let copiedCount = 0;

  const synced = materials.map((mat) => {
    const currentDiffuse = normalizeRgba(mat.diffuseColor) ?? config.defaultViewportColor;
    if (mat.hasImageTexture) {
      anyTextured = true;
      return {
        name: mat.name,
        diffuseColor: currentDiffuse,
        copiedFromBaseColor: false,
        usesTexture: true,
      };
    }

    const baseRgba = normalizeRgba(mat.baseColor);
    if (baseRgba && isDefaultViewportColor(currentDiffuse, config)) {
      copiedCount += 1;
      return {
        name: mat.name,
        diffuseColor: baseRgba,
        copiedFromBaseColor: true,
        usesTexture: false,
      };
    }

    return {
      name: mat.name,
      diffuseColor: currentDiffuse,
      copiedFromBaseColor: false,
      usesTexture: false,
    };
  });

  return {
    colorType: anyTextured ? 'TEXTURE' : 'MATERIAL',
    materials: synced,
    copiedCount,
  };
}
