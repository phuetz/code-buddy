"""Second controlled pass: recolour cloth and project D2 facial detail.

The photo/drawing is explicitly the reference supplied for the project. Projection is
limited to the front of the face; profile/back retain the source TRELLIS colour.
"""
import argparse
import json
import sys
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from atelier import render_angles


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--blend', type=Path, required=True)
    parser.add_argument('--reference', type=Path, required=True)
    parser.add_argument('--hair-reference', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(sys.argv[sys.argv.index('--') + 1:])
    args.output.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.open_mainfile(filepath=str(args.blend))
    low = bpy.data.objects['Lisa-D2']
    image = next(n.image for n in low.data.materials[0].node_tree.nodes if n.type == 'TEX_IMAGE')
    size = image.size[0]
    pixels = np.array(image.pixels[:], dtype='f4').reshape(size, size, 4)
    r, g, b = [pixels[:, :, i].copy() for i in range(3)]
    cloth = (b > r * 1.18) & (b > g * 1.05)
    pixels[cloth, :3] *= [1.05, .62, 1.02]
    hair = (r > g * 1.15) & (r > b * 1.2) & (r < .4)
    pixels[hair, :3] *= [.90, .79, .72]
    ref = bpy.data.images.load(str(args.reference), check_existing=False)
    reference = np.array(ref.pixels[:], dtype='f4').reshape(ref.size[1], ref.size[0], 4)
    hair_ref = bpy.data.images.load(str(args.hair_reference), check_existing=False)
    hair_reference = np.array(hair_ref.pixels[:], dtype='f4').reshape(hair_ref.size[1], hair_ref.size[0], 4)
    uvdata = low.data.uv_layers.active.data
    low.data.calc_loop_triangles()
    touched = np.zeros((size, size), dtype=bool)
    coverage = np.zeros((size, size), dtype=bool)
    for face in low.data.loop_triangles:
        points = np.array([low.data.vertices[i].co[:] for i in face.vertices])
        # Front is Blender -Y. Reject hair, neck and back by spatial region.
        needs_projection = points[:, 2].max() >= 1.03 and points[:, 1].min() <= -.02
        uv = np.array([uvdata[i].uv[:] for i in face.loops]) * size
        lo = np.maximum(np.floor(uv.min(0)).astype(int), 0)
        hi = np.minimum(np.ceil(uv.max(0)).astype(int), size - 1)
        if np.any(lo > hi):
            continue
        yy, xx = np.mgrid[lo[1]:hi[1] + 1, lo[0]:hi[0] + 1]
        xs, ys = xx.ravel(), yy.ravel()
        matrix = np.column_stack((uv[0] - uv[2], uv[1] - uv[2]))
        if abs(np.linalg.det(matrix)) < 1e-8:
            continue
        w = (np.column_stack((xs + .5, ys + .5)) - uv[2]) @ np.linalg.inv(matrix).T
        inside = (w[:, 0] >= 0) & (w[:, 1] >= 0) & (w.sum(1) <= 1)
        xs, ys, w = xs[inside], ys[inside], w[inside]
        coverage[ys, xs] = True
        if not needs_projection:
            continue
        world = w[:, 0, None] * points[0] + w[:, 1, None] * points[1] + (1 - w.sum(1))[:, None] * points[2]
        x, y, z = world.T
        original = pixels[ys, xs, :3].copy()
        hrx = 512 + x / .0011
        hry = np.interp(z, [1.03, 1.10, 1.23, 1.36, 1.485, 1.55, 1.65], [558, 495, 380, 315, 200, 120, 45])
        hsx = np.clip(hrx.astype(int), 0, hair_ref.size[0] - 1)
        hsy = np.clip((hair_ref.size[1] - 1 - hry).astype(int), 0, hair_ref.size[1] - 1)
        sample = hair_reference[hsy, hsx, :3]
        source_hair = (original[:, 0] > original[:, 1] * 1.18) & (original[:, 0] > original[:, 2] * 1.20) & (original[:, 0] < .4)
        target_hair = (sample[:, 0] > sample[:, 1] * 1.12) & (sample[:, 0] > sample[:, 2] * 1.15) & (sample[:, 0] < .65)
        ha = source_hair * target_hair * np.clip((-y - .02) / .07, 0, 1) * .75
        ha *= np.clip((-face.normal.y - .05) / .5, 0, 1)
        ha[(abs(x) < .115) & (z > 1.36) & (z < 1.58)] = 0
        pixels[ys, xs, :3] = original * (1 - ha[:, None]) + sample * ha[:, None]
        original = pixels[ys, xs, :3].copy()
        # Registered on measured full-resolution render pixels (eyes y=150,
        # mouth y=190): model eyes z=1.485, mouth z=1.406.
        rx = 498 + x / .00102
        ry = np.interp(z, [1.37, 1.406, 1.437, 1.485, 1.52, 1.56], [325, 280, 255, 208, 180, 115])
        sx = np.clip(rx.astype(int), 0, ref.size[0] - 1)
        sy = np.clip((ref.size[1] - 1 - ry).astype(int), 0, ref.size[1] - 1)
        # A soft oval protects the actual hairline and creates no hard decal edge.
        oval = (x / .108) ** 2 + ((z - 1.467) / .104) ** 2
        alpha = np.clip((1 - oval) / .20, 0, 1) * np.clip((-y - .055) / .035, 0, 1)
        # Preserve brown hair that lies in front of the forehead/temples.
        brown = (original[:, 0] > original[:, 1] * 1.15) & (original[:, 0] < .32)
        alpha[brown & (z > 1.54)] = 0
        ref_hair = (reference[sy, sx, 0] < .45) & (abs(x) > .055) & (z < 1.445)
        alpha[ref_hair] = 0
        alpha[(z < 1.37) | (z > 1.56)] = 0
        alpha *= np.clip((z - 1.395) / .015, 0, 1)
        pixels[ys, xs, :3] = original * (1 - alpha[:, None]) + reference[sy, sx, :3] * alpha[:, None]
        touched[ys[alpha > .1], xs[alpha > .1]] = True
    # Rebuild UV padding AFTER recolouring/projection. The original bake margin
    # otherwise retains the old face, which bilinear filtering reveals as cracks.
    valid = coverage.copy()
    for _ in range(12):
        colours = np.zeros_like(pixels[:, :, :3])
        counts = np.zeros((size, size), dtype='f4')
        for axis, shift in [(0, 1), (0, -1), (1, 1), (1, -1)]:
            mask = np.roll(valid, shift, axis=axis)
            colour = np.roll(pixels[:, :, :3], shift, axis=axis)
            if axis == 0:
                mask[0 if shift == 1 else -1, :] = False
            else:
                mask[:, 0 if shift == 1 else -1] = False
            colours += colour * mask[:, :, None]
            counts += mask
        added = ~valid & (counts > 0)
        pixels[added, :3] = colours[added] / counts[added, None]
        valid |= added
    # Replace the image datablock: repacking an already-packed image can retain
    # its old payload when the .blend is reopened by the next pipeline stage.
    previous = image
    image = bpy.data.images.new('Lisa-D2-refined', width=size, height=size, alpha=False)
    image.pixels.foreach_set(pixels.ravel())
    image.update()
    for node in low.data.materials[0].node_tree.nodes:
        if node.type == 'TEX_IMAGE' and node.image == previous:
            node.image = image
    image.filepath_raw = str(args.output / 'lisa-d2-albedo.png')
    image.file_format = 'PNG'
    image.save()
    image.pack()
    bpy.ops.wm.save_as_mainfile(filepath=str(args.output / 'nettoyage.blend'))
    render_angles(args.output)
    report = dict(face_texels_projected=int(touched.sum()), cloth_texels=int(cloth.sum()),
                  hair_texels=int(hair.sum()), reference=str(args.reference),
                  limits='Frontal projection, no new eyelid or eye geometry; side/back retain TRELLIS colour')
    (args.output / 'refinement.json').write_text(json.dumps(report, indent=2) + '\n')
    print('REFINED', json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
