"""Reconstruct TRELLIS surfaces, using the salon objects' proven voxel method.

Source GLB is never modified. Coordinates in the NPZ are Blender Z-up, metres.
Dependencies: numpy, trimesh, scipy, scikit-image (see README).
"""
import argparse
import hashlib
import json
import struct
import io
from pathlib import Path

import numpy as np
import trimesh
from scipy.ndimage import binary_closing, binary_fill_holes, gaussian_filter, label
from skimage.measure import marching_cubes
from scipy.spatial import cKDTree
from PIL import Image


def read_glb(path):
    data = path.read_bytes()
    size = struct.unpack_from('<I', data, 12)[0]
    return json.loads(data[20:20 + size]), bytearray(data[28 + size:])


def accessor(gltf, binary, index):
    spec = gltf['accessors'][index]
    view = gltf['bufferViews'][spec['bufferView']]
    width = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3}[spec['type']]
    return np.frombuffer(binary, dtype={5126: '<f4', 5125: '<u4', 5123: '<u2'}[spec['componentType']],
                         count=spec['count'] * width,
                         offset=view.get('byteOffset', 0) + spec.get('byteOffset', 0)).reshape(-1, width)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--pitch', type=float, default=.0035)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    gltf, binary = read_glb(args.source)
    primitive = gltf['meshes'][0]['primitives'][0]
    positions = accessor(gltf, binary, primitive['attributes']['POSITION'])
    normals = accessor(gltf, binary, primitive['attributes']['NORMAL'])
    indices = accessor(gltf, binary, primitive['indices']).reshape(-1, 3)
    cross = np.cross(positions[indices[:, 1]] - positions[indices[:, 0]],
                     positions[indices[:, 2]] - positions[indices[:, 0]])
    opposed = (cross * normals[indices].sum(1)).sum(1) < 0
    indices[opposed] = indices[opposed][:, [0, 2, 1]]
    material = gltf['materials'][0]['pbrMetallicRoughness']
    material.pop('metallicRoughnessTexture', None)
    material.update(metallicFactor=0, roughnessFactor=.72)
    document = json.dumps(gltf, separators=(',', ':')).encode()
    document += b' ' * (-len(document) % 4)
    binary += b'\0' * (-len(binary) % 4)
    fixed = struct.pack('<III', 0x46546c67, 2, 28 + len(document) + len(binary))
    fixed += struct.pack('<II', len(document), 0x4e4f534a) + document
    fixed += struct.pack('<II', len(binary), 0x004e4942) + binary
    (args.output / 'source-fixed.glb').write_bytes(fixed)
    points = np.column_stack((positions[:, 0], -positions[:, 2], positions[:, 1])).astype('f8')
    low, high = points.min(0), points.max(0)
    scale = 1.65 / (high[2] - low[2])
    points = (points - [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2, low[2]]) * scale
    mesh = trimesh.Trimesh(points, indices.copy(), process=False)
    grid = mesh.voxelized(args.pitch)
    occupied = np.pad(grid.matrix, 3)
    # Scan openings can leave an unfilled double wall. The three-axis interval
    # intersection was also verified in the previous Lisa retopology reprise.
    hulls = []
    for axis in range(3):
        forward = np.maximum.accumulate(occupied, axis=axis)
        backward = np.flip(np.maximum.accumulate(np.flip(occupied, axis=axis), axis=axis), axis=axis)
        hulls.append(forward & backward)
    filled = binary_fill_holes(binary_closing(np.logical_and.reduce(hulls)))
    field = gaussian_filter(filled.astype('f4'), sigma=.8)
    filled = binary_fill_holes(field > .45)
    labels, count = label(filled)
    sizes = np.bincount(labels.ravel())
    keep = np.flatnonzero(sizes >= 128)
    keep = keep[keep != 0]
    filled = np.isin(labels, keep)
    # Anatomical closed pieces prevent scan bridges from stretching into sails.
    # Hair is kept on the body/head even where it touches the sleeves.
    ijk = np.column_stack(np.nonzero(filled))
    world = grid.translation + (ijk - 3) * args.pitch
    x, y, z = world.T
    boundary = np.interp(z, [.70, .85, 1.0, 1.18, 1.27], [.18, .17, .15, .125, .14])
    candidate = (abs(x) > boundary) & (z > .71) & (z < 1.265)
    view = gltf['bufferViews'][gltf['images'][0]['bufferView']]
    source_bitmap = np.asarray(Image.open(io.BytesIO(binary[view.get('byteOffset', 0):view.get('byteOffset', 0) + view['byteLength']])).convert('RGB')) / 255
    uv = accessor(gltf, binary, primitive['attributes']['TEXCOORD_0'])
    _, nearest = cKDTree(points).query(world[candidate], workers=4)
    sx = np.clip((uv[nearest, 0] * (source_bitmap.shape[1] - 1)).astype(int), 0, source_bitmap.shape[1] - 1)
    sy = np.clip(((1 - uv[nearest, 1]) * (source_bitmap.shape[0] - 1)).astype(int), 0, source_bitmap.shape[0] - 1)
    r, g, b = source_bitmap[sy, sx].T
    hair = np.zeros(len(world), dtype=bool)
    hair[candidate] = ((r > b * 1.02) | (y[candidate] > .06)) & (z[candidate] > 1.00)
    arm_mask = np.zeros_like(filled)
    arm_mask[tuple(ijk[(candidate & ~hair)].T)] = True
    arm_mask = gaussian_filter(arm_mask.astype('f4'), sigma=1.2) > .45
    arm = arm_mask[tuple(ijk.T)]
    parts = []
    for mask in [~arm, arm & (x > 0), arm & (x < 0)]:
        volume = np.zeros_like(filled)
        volume[tuple(ijk[mask].T)] = True
        volume = binary_fill_holes(binary_closing(volume))
        labels_part, _ = label(volume)
        sizes_part = np.bincount(labels_part.ravel())
        retain = np.flatnonzero(sizes_part >= 128)
        volume = np.isin(labels_part, retain[retain != 0])
        parts.append(volume)
    vertices, faces, offset = [], [], 0
    part_counts = []
    for part in parts:
        field = gaussian_filter(part.astype('f4'), sigma=.8)
        v, f, _, _ = marching_cubes(field, .55, spacing=(args.pitch,) * 3, allow_degenerate=False)
        v += grid.translation - 3 * args.pitch
        vertices.append(v)
        faces.append(f + offset)
        offset += len(v)
        part_counts.append(int(part.sum()))
    vertices, faces = np.concatenate(vertices), np.concatenate(faces)
    np.savez_compressed(args.output / 'surface.npz', vertices=vertices.astype('f4'), faces=faces.astype('i4'))
    report = dict(source=str(args.source), source_sha256=hashlib.sha256(args.source.read_bytes()).hexdigest(),
                  source_bytes=args.source.stat().st_size, source_triangles=len(indices),
                  reversed_source_faces=int(opposed.sum()), height_m=1.65, voxel_m=args.pitch,
                  reconstructed_triangles=len(faces), source_to_metres=scale,
                  retained_components=len(keep), removed_small_components=int(count - len(keep)),
                  anatomical_voxel_counts=part_counts,
                  method='salon voxel reconstruction + Lisa three-axis interval closure; remove <128 voxel fragments')
    (args.output / 'preparation.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
