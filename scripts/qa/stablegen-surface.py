"""Ferme le scan sans dépendre du sens des faces, CPU sur gpu-worker.

Intersection des intervalles occupés sur trois axes, puis isosurface lissée.
La texture originale n'est pas transférée : StableGen la repeindra.
"""
import json
import argparse
from pathlib import Path
import os

import numpy as np
from scipy.ndimage import binary_closing, binary_fill_holes, gaussian_filter, label
from skimage.measure import marching_cubes
import trimesh


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--case', choices=['A', 'B'], default='A')
    args = parser.parse_args()
    root = Path(os.environ.get('LISA_STABLEGEN_ROOT', 'C:/flotte/lisa-stablegen-20261018'))
    source = root / ('input/original.glb' if args.case == 'A' else 'output/B/shape.glb')
    mesh = trimesh.load(source, force='mesh', process=False)
    pitch = float(np.ptp(mesh.vertices, axis=0).max() / 500)
    grid = mesh.voxelized(pitch)
    occupied = np.pad(grid.matrix, 3)
    filled = np.ones_like(occupied)
    for axis in range(3):
        forward = np.maximum.accumulate(occupied, axis=axis)
        backward = np.flip(np.maximum.accumulate(np.flip(occupied, axis=axis), axis=axis), axis=axis)
        filled &= forward & backward
    filled = binary_fill_holes(binary_closing(filled))
    labels, _ = label(filled)
    counts = np.bincount(labels.ravel())
    keep = np.flatnonzero(counts >= 128)
    keep = keep[keep != 0]
    filled = np.isin(labels, keep)
    field = gaussian_filter(filled.astype(np.float32), sigma=0.65)
    vertices, faces, _, _ = marching_cubes(field, 0.45, spacing=(pitch,) * 3, allow_degenerate=False)
    vertices += grid.translation - 3 * pitch
    surface = trimesh.Trimesh(vertices, faces, process=True)
    surface.fix_normals()
    surface.export(root / ('input/' + args.case + '-surface.glb'))
    report = {'source': str(source), 'pitch': pitch, 'source_bounds': mesh.bounds.tolist(), 'output_bounds': surface.bounds.tolist(),
        'source_triangles': len(mesh.faces), 'reconstructed_triangles': len(surface.faces),
        'watertight': bool(surface.is_watertight), 'volume': float(surface.volume),
        'retained_components': len(keep), 'source_voxels': int(occupied.sum()), 'filled_voxels': int(filled.sum()),
        'method': 'three-axis interval intersection, binary closing/fill, Gaussian sigma 0.65, marching cubes 0.45'}
    filename = 'surface.json' if args.case == 'A' else 'surface-B.json'
    (root / 'logs' / filename).write_text(json.dumps(report, indent=2))
    print(json.dumps(report), flush=True)


if __name__ == '__main__':
    main()
