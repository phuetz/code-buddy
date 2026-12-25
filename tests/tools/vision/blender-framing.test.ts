/**
 * Unit + headless Blender integration tests for volume-quantile camera framing
 * (95% cumulative volume from validated JSON config) and Workbench Base Color
 * -> diffuse_color synchronization. One `it()` per behavior.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inflateSync } from 'node:zlib';
import {
  loadBlenderFramingConfig,
  parseBlenderFramingConfig,
} from '../../../src/config/blender-framing-config.js';
import {
  computeCameraPoseForBounds,
  frameSceneCamera,
  selectFramedMeshesByVolume,
  syncWorkbenchMaterialColors,
  type MeshVolumeSample,
} from '../../../src/tools/vision/blender-framing.js';
import { renderBlenderFramedPreview } from '../../../src/tools/vision/blender-render.js';

function hasBlenderBinary(): boolean {
  try {
    execFileSync('blender', ['--version'], {
      stdio: 'ignore',
      timeout: 10_000,
      env: { ...process.env, DISPLAY: '', WAYLAND_DISPLAY: '' },
    });
    return true;
  } catch {
    return false;
  }
}

/** Decode an 8-bit RGB/RGBA non-interlaced PNG buffer and return its center pixel [R, G, B]. */
function readCenterPixelRgb(pngBytes: Buffer): [number, number, number] {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!pngBytes.subarray(0, 8).equals(signature)) {
    throw new Error('Not a valid PNG file');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= pngBytes.length) {
    const length = pngBytes.readUInt32BE(offset);
    const type = pngBytes.subarray(offset + 4, offset + 8).toString('ascii');
    const data = pngBytes.subarray(offset + 8, offset + 8 + length);
    offset += 12 + length;

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8] ?? 0;
      colorType = data[9] ?? 0;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
  }

  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const recon = Buffer.alloc(height * stride);

  const paeth = (a: number, b: number, c: number): number => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    return pb <= pc ? b : c;
  };

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)] ?? 0;
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[rowIn + i] ?? 0;
      const a = i >= bpp ? (recon[rowOut + i - bpp] ?? 0) : 0;
      const b = y > 0 ? (recon[rowOut - stride + i] ?? 0) : 0;
      const c = y > 0 && i >= bpp ? (recon[rowOut - stride + i - bpp] ?? 0) : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (x + paeth(a, b, c)) & 0xff;
      recon[rowOut + i] = val;
    }
  }

  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  const idx = cy * stride + cx * bpp;
  return [recon[idx] ?? 0, recon[idx + 1] ?? 0, recon[idx + 2] ?? 0];
}

describe('Blender framing config & volume-quantile framing', () => {
  it('loads the 0.95 volume share threshold and camera margin from validated JSON config', () => {
    const config = loadBlenderFramingConfig({ HOME: tmpdir() });
    expect(config.volumeShare).toBe(0.95);
    expect(config.cameraMargin).toBe(1.15);
    expect(config.maxTextureLinks).toBe(4);
  });

  it('rejects invalid JSON framing configurations with clear error messages', () => {
    expect(() =>
      parseBlenderFramingConfig({
        ...loadBlenderFramingConfig({ HOME: tmpdir() }),
        volumeShare: 0,
      }),
    ).toThrow(/volumeShare/);

    expect(() =>
      parseBlenderFramingConfig({
        ...loadBlenderFramingConfig({ HOME: tmpdir() }),
        volumeShare: 1.2,
      }),
    ).toThrow(/volumeShare/);

    expect(() =>
      parseBlenderFramingConfig({
        ...loadBlenderFramingConfig({ HOME: tmpdir() }),
        cameraMargin: 0.8,
      }),
    ).toThrow(/cameraMargin/);

    expect(() =>
      parseBlenderFramingConfig({
        ...loadBlenderFramingConfig({ HOME: tmpdir() }),
        unexpectedKey: true,
      }),
    ).toThrow(/unknown field/i);
  });

  it('excludes thin low-volume appendages (antenna/cable) once 95% of total volume is framed', () => {
    const meshes: MeshVolumeSample[] = [
      {
        name: 'antenna_whip',
        volume: 0.002, // 0.01m x 0.01m x 20m -> 0.2% of volume, stretches Z to 21m
        bounds: { min: [-0.005, -0.005, 1], max: [0.005, 0.005, 21] },
      },
      {
        name: 'headset_body',
        volume: 1.0, // 1m x 1m x 1m -> 99.8% of volume
        bounds: { min: [-0.5, -0.5, 0], max: [0.5, 0.5, 1] },
      },
    ];

    const framed = frameSceneCamera(meshes, {
      direction: [0, -1, 0],
      width: 512,
      height: 384,
    });
    expect(framed.ok).toBe(true);
    if (!framed.ok) return;

    expect(framed.selection.keptMeshes).toEqual(['headset_body']);
    expect(framed.selection.excludedMeshes).toEqual(['antenna_whip']);
    expect(framed.selection.framedBounds).toEqual({
      min: [-0.5, -0.5, 0],
      max: [0.5, 0.5, 1],
    });

    // Compare against full 100% bounds (old logic): the antenna forces >= 8x pullback.
    const unclipped = computeCameraPoseForBounds(framed.selection.totalBounds, {
      direction: [0, -1, 0],
      width: 512,
      height: 384,
    });
    expect(unclipped.ok).toBe(true);
    if (!unclipped.ok) return;

    expect(framed.pose.distance).toBeLessThan(3.5);
    expect(unclipped.distance).toBeGreaterThan(framed.pose.distance * 8);
  });

  it('returns a clear structured error without throwing when the scene has no mesh objects', () => {
    const result = frameSceneCamera([]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('NO_MESH_OBJECTS');
    expect(result.message).toMatch(/no mesh/i);
  });

  it('handles zero-volume planar meshes and collapsed single-point bounds without division by zero', () => {
    const planar: MeshVolumeSample[] = [
      {
        name: 'ground_card',
        volume: 0,
        bounds: { min: [-2, -2, 0], max: [2, 2, 0] },
      },
      {
        name: 'collapsed_vertex',
        volume: Number.NaN,
        bounds: { min: [0, 0, 0], max: [0, 0, 0] },
      },
    ];

    const selection = selectFramedMeshesByVolume(planar);
    expect(selection.ok).toBe(true);
    if (!selection.ok) return;
    expect(selection.zeroVolumeFallback).toBe(true);
    expect(selection.message).toMatch(/zero/i);

    const collapsedPose = computeCameraPoseForBounds({
      min: [1, 1, 1],
      max: [1, 1, 1],
    });
    expect(collapsedPose.ok).toBe(true);
    if (!collapsedPose.ok) return;
    expect(collapsedPose.degenerateBoundsFallback).toBe(true);
    expect(Number.isFinite(collapsedPose.distance)).toBe(true);
    expect(collapsedPose.distance).toBeGreaterThan(0);
  });

  it('copies shader Base Color to RGBA diffuse_color for Workbench without overwriting custom viewport colors', () => {
    const sync = syncWorkbenchMaterialColors([
      {
        name: 'pbr_red_rgb3',
        baseColor: [0.9, 0.1, 0.1], // 3-tuple RGB normalized to 4-tuple RGBA
        diffuseColor: [0.8, 0.8, 0.8, 1.0],
      },
      {
        name: 'author_custom_viewport',
        baseColor: [0.9, 0.1, 0.1, 1.0],
        diffuseColor: [0.1, 0.2, 0.95, 1.0], // already customized -> preserved
      },
    ]);

    expect(sync.colorType).toBe('MATERIAL');
    expect(sync.copiedCount).toBe(1);
    expect(sync.materials[0]?.diffuseColor).toEqual([0.9, 0.1, 0.1, 1.0]);
    expect(sync.materials[0]?.copiedFromBaseColor).toBe(true);
    expect(sync.materials[1]?.diffuseColor).toEqual([0.1, 0.2, 0.95, 1.0]);
    expect(sync.materials[1]?.copiedFromBaseColor).toBe(false);
  });

  it('switches Workbench color mode to TEXTURE when an upstream image texture feeds Base Color', () => {
    const sync = syncWorkbenchMaterialColors([
      {
        name: 'albedo_textured',
        baseColor: [1, 1, 1, 1],
        diffuseColor: [0.8, 0.8, 0.8, 1.0],
        hasImageTexture: true,
      },
    ]);
    expect(sync.colorType).toBe('TEXTURE');
    expect(sync.copiedCount).toBe(0);
    expect(sync.materials[0]?.usesTexture).toBe(true);
  });

  it.skipIf(!hasBlenderBinary())(
    'renders a tight colored Workbench preview in headless Blender without letting a 20m antenna zoom out',
    async () => {
      const scratchBase = process.env.HOME?.trim() || tmpdir();
      const workDir = mkdtempSync(join(scratchBase, 'cb-blender-framing-'));
      try {
        const scriptPath = join(workDir, 'build_antenna_scene.py');
        const outPng = join(workDir, 'preview.png');
        writeFileSync(
          scriptPath,
          [
            'import bpy',
            'bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 0.0))',
            'body = bpy.context.active_object',
            'body.name = "BodyCube"',
            'mat = bpy.data.materials.new(name="BrightRedPBR")',
            'mat.use_nodes = True',
            'bsdf = mat.node_tree.nodes.get("Principled BSDF")',
            'bsdf.inputs["Base Color"].default_value = (0.95, 0.05, 0.05, 1.0)',
            '# Leave mat.diffuse_color untouched at default grey (0.8, 0.8, 0.8, 1.0)',
            'body.data.materials.append(mat)',
            '',
            '# Add a 20m tall thin antenna (0.01 x 0.01 x 20 -> volume 0.002 vs body 1.0)',
            'bpy.ops.mesh.primitive_cube_add(size=1.0, location=(0.0, 0.0, 10.5))',
            'antenna = bpy.context.active_object',
            'antenna.name = "LongThinAntenna"',
            'antenna.scale = (0.01, 0.01, 20.0)',
            'bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)',
          ].join('\n'),
          'utf8',
        );

        const res = await renderBlenderFramedPreview(
          {
            outPath: outPng,
            pythonScript: scriptPath,
            engine: 'WORKBENCH',
            width: 128,
            height: 96,
          },
          { timeoutMs: 60_000 },
        );

        expect(res.ok).toBe(true);
        expect(res.keptMeshes).toEqual(['BodyCube']);
        expect(res.excludedMeshes).toEqual(['LongThinAntenna']);
        expect(res.copiedMaterials).toContain('BrightRedPBR');
        expect(res.cameraDistance).toBeDefined();
        expect(res.cameraDistance!).toBeLessThan(4.0);

        // Center pixel of the rendered PNG must show the red cube (R >> G and R >> B),
        // proving both tight framing on BodyCube AND Base Color -> diffuse_color copy!
        const [r, g, b] = readCenterPixelRgb(readFileSync(outPng));
        expect(r).toBeGreaterThanOrEqual(120);
        expect(r).toBeGreaterThan(g * 3);
        expect(r).toBeGreaterThan(b * 3);

        // Contrast against old behavior (100% bounds + no Base Color copy) in real Blender:
        const oldPng = join(workDir, 'preview-old.png');
        const oldRes = await renderBlenderFramedPreview(
          {
            outPath: oldPng,
            pythonScript: scriptPath,
            engine: 'WORKBENCH',
            width: 128,
            height: 96,
            volumeShare: 1.0,
            syncWorkbenchColors: false,
          },
          { timeoutMs: 60_000 },
        );
        expect(oldRes.ok).toBe(true);
        expect(oldRes.cameraDistance!).toBeGreaterThan(res.cameraDistance! * 8);
        const [rOld, gOld, bOld] = readCenterPixelRgb(readFileSync(oldPng));
        expect(Math.abs(rOld - gOld)).toBeLessThanOrEqual(3);
        expect(Math.abs(rOld - bOld)).toBeLessThanOrEqual(3);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    90_000,
  );
});
