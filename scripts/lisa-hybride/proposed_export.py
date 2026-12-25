"""Proposed job-102 fix, deliberately NOT applied to the queued Colab job.

Use the physical voxel step, never sparse spatial_shape as a world resolution.
The caller must still validate UV coverage and nonzero attributes inside to_glb.
"""
import numpy as np


def corrected_arguments(mesh):
    origin = mesh.origin.detach().cpu().numpy().astype(float)
    step = np.broadcast_to(np.asarray(mesh.voxel_size, dtype=float), (3,))
    if not np.isfinite(step).all() or np.any(step <= 0):
        raise ValueError('Invalid physical voxel size')
    # Job 102 decodes the explicitly selected 512 pipeline, not a cropped grid.
    resolution = 512
    if not np.allclose(step, 1 / resolution):
        raise ValueError('This proposal is for job 102 / resolution 512')
    return dict(vertices=mesh.vertices, faces=mesh.faces,
                attr_volume=mesh.attrs, coords=mesh.coords, attr_layout=mesh.layout,
                aabb=np.stack((origin, origin + resolution * step)),
                voxel_size=step.tolist(),
                decimation_target=100000, texture_size=2048,
                remesh=True, remesh_band=1, remesh_project=0,
                verbose=True, use_tqdm=True)
